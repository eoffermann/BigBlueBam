import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import pino from 'pino';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  resolve,
  matchesAllowedToolPattern,
  type AccountGroupMembership,
  type PermissionContext,
} from '@bigbluebam/permissions';
import { ApiClient } from '../src/middleware/api-client.js';
import {
  attachPolicyGate,
  createPolicyGate,
  projectIdFromArgs,
  registerTool,
  resetUnmappedToolWarnings,
} from '../src/lib/register-tool.js';
import { handleToolsCall, type ToolsCallDeps } from '../src/routes/tools-call.js';
import { loadEnv, readPermissionsApiUrl, readPermissionsEnforceMode } from '../src/env.js';

/**
 * Per-action permission enforcement at the MCP layer.
 *
 * The api side is simulated by a fetch stub that runs the real resolver
 * from @bigbluebam/permissions over a small fixture, loading org-scope
 * memberships only for the org named in the request scope, the same way
 * POST /internal/permissions/dual-read does. Built-in roles live on
 * org-scope memberships, so these tests only pass when MCP sends the org
 * the call runs in.
 */

const logger = pino({ level: 'silent' });

const API_URL = 'http://api.test';
const RESOLVER_URL = 'http://api-internal.test';
const INTERNAL_SECRET = 'i'.repeat(40);

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';

const MEMBER_ID = 'a0000000-0000-4000-8000-000000000001';
const VIEWER_ID = 'a0000000-0000-4000-8000-000000000002';
const BOLT_SA_ID = 'a0000000-0000-4000-8000-000000000003';
const NARROW_AGENT_ID = 'a0000000-0000-4000-8000-000000000004';
const TWO_ORG_SA_ID = 'a0000000-0000-4000-8000-000000000005';

const MEMBER_GROUP = 'b0000000-0000-4000-8000-000000000001';
const VIEWER_GROUP = 'b0000000-0000-4000-8000-000000000002';

const GROUP_DEFAULTS = new Map<string, boolean>([
  [`${MEMBER_GROUP}:bam.task.create`, true],
  [`${MEMBER_GROUP}:bam.task.get`, true],
  [`${MEMBER_GROUP}:bam.task.delete`, true],
  [`${VIEWER_GROUP}:bam.task.get`, true],
  [`${VIEWER_GROUP}:bam.task.create`, false],
  [`${VIEWER_GROUP}:bam.task.delete`, false],
]);

interface FixtureUser {
  token: string;
  kind: 'human' | 'service';
  /** Org /auth/me reports for this token. */
  me_org: string;
  memberships: AccountGroupMembership[];
  allowed_tools?: string[];
}

const orgMember = (group_id: string, org: string): AccountGroupMembership => ({
  group_id,
  scope_type: 'org',
  scope_id: org,
  detached_at: null,
});

const USERS: Record<string, FixtureUser> = {
  [MEMBER_ID]: {
    token: 'tok-member',
    kind: 'human',
    me_org: ORG,
    memberships: [orgMember(MEMBER_GROUP, ORG)],
  },
  [VIEWER_ID]: {
    token: 'tok-viewer',
    kind: 'human',
    me_org: ORG,
    memberships: [orgMember(VIEWER_GROUP, ORG)],
  },
  // The Bolt service account: its key is pinned to the automation's org
  // (/auth/me reports ORG) and it holds Member there.
  [BOLT_SA_ID]: {
    token: 'tok-bolt-sa',
    kind: 'service',
    me_org: ORG,
    memberships: [orgMember(MEMBER_GROUP, ORG)],
    allowed_tools: ['*'],
  },
  // A service account whose key is pinned to OTHER_ORG but which also holds
  // Member in ORG. Calls for ORG would run in OTHER_ORG downstream.
  [TWO_ORG_SA_ID]: {
    token: 'tok-two-org-sa',
    kind: 'service',
    me_org: OTHER_ORG,
    memberships: [orgMember(MEMBER_GROUP, ORG)],
    allowed_tools: ['*'],
  },
  [NARROW_AGENT_ID]: {
    token: 'tok-narrow',
    kind: 'service',
    me_org: ORG,
    memberships: [orgMember(MEMBER_GROUP, ORG)],
    allowed_tools: ['create_task', 'get_*'],
  },
};

const userByToken = (token: string) =>
  Object.entries(USERS).find(([, u]) => u.token === token) ?? null;

interface ResolverRequest {
  user_id: string;
  permission_id: string;
  tool_name?: string;
  scope: { org_id: string | null; project_id: string | null };
}

const resolverCalls: ResolverRequest[] = [];

function response(status: number, data: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;

  if (url === `${API_URL}/auth/me`) {
    const hit = userByToken((headers.Authorization ?? '').replace(/^Bearer /, ''));
    if (!hit) return response(401, { error: { code: 'UNAUTHORIZED' } });
    const [id, u] = hit;
    return response(200, { data: { id, kind: u.kind, org_id: u.me_org, active_org_id: u.me_org } });
  }

  const check = url.match(/\/v1\/agent-policies\/([^/]+)\/check\?tool=(.+)$/);
  if (check) {
    // The outer agent-policy gate: tool-name globs.
    const u = USERS[check[1]!];
    const tool = decodeURIComponent(check[2]!);
    const allowed = (u?.allowed_tools ?? []).some((p) => matchesAllowedToolPattern(p, tool));
    return response(200, {
      data: allowed
        ? { allowed: true }
        : { allowed: false, reason: 'TOOL_NOT_ALLOWED', agent_user_id: check[1] },
    });
  }

  if (url === `${RESOLVER_URL}/internal/permissions/dual-read`) {
    if (headers['X-Internal-Secret'] !== INTERNAL_SECRET) return response(401, {});
    const body = JSON.parse(String(init?.body)) as ResolverRequest;
    resolverCalls.push(body);
    const u = USERS[body.user_id];
    if (!u) return response(404, {});
    const orgId = body.scope?.org_id ?? null;
    const ctx: PermissionContext = {
      subject: { id: body.user_id, is_superuser: false, kind: u.kind, api_key_scope: null },
      // Same filter as the api route: org-scope rows only for the scope's org.
      memberships: u.memberships.filter(
        (m) => m.scope_type !== 'org' || (orgId !== null && m.scope_id === orgId),
      ),
      account_overrides: [],
      group_defaults: GROUP_DEFAULTS,
      agent_policy: u.kind === 'human' ? undefined : { enabled: true, allowed_tools: u.allowed_tools ?? [] },
    };
    const result = resolve(
      ctx,
      body.permission_id,
      { org_id: orgId, project_id: body.scope?.project_id ?? null },
      { tool_name: body.tool_name ?? null },
    );
    return response(200, { data: { decision: result.decision, reason: result.reason } });
  }

  return response(404, {});
});

type ToolHandler = (args: Record<string, unknown>) => Promise<any>;

function createMockServer() {
  const tools = new Map<string, ToolHandler>();
  const server = {
    tool: (name: string, _d: string, _s: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  return { server, tools };
}

/** Registers create_task / delete_task / get_task with handlers that record runs. */
function registerTaskTools(server: McpServer, ran: string[]) {
  for (const name of ['create_task', 'delete_task', 'get_task']) {
    registerTool(server, {
      name,
      description: `test ${name}`,
      input: { project_id: z.string().optional() },
      returns: z.object({}).passthrough(),
      handler: async () => {
        ran.push(name);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] };
      },
    });
  }
}

function buildSession(token: string, orgId?: string | null) {
  const { server, tools } = createMockServer();
  const ran: string[] = [];
  const gate = createPolicyGate({
    apiClient: new ApiClient(API_URL, token, logger),
    logger,
    sessionId: `s-${token}`,
    orgId,
  });
  attachPolicyGate(server, gate);
  registerTaskTools(server, ran);
  return { server, tools, ran };
}

function errorCode(result: { isError?: boolean; content: { text: string }[] }): string | null {
  if (!result.isError) return null;
  return (JSON.parse(result.content[0]!.text) as { error: { code: string } }).error.code;
}

const ENV_KEYS = ['BBB_PERMISSIONS_ENFORCE', 'INTERNAL_SERVICE_SECRET', 'BBB_API_INTERNAL_URL', 'API_INTERNAL_URL'];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.BBB_PERMISSIONS_ENFORCE = 'on';
  process.env.INTERNAL_SERVICE_SECRET = INTERNAL_SECRET;
  process.env.BBB_API_INTERNAL_URL = RESOLVER_URL;
  resolverCalls.length = 0;
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.unstubAllGlobals();
});

describe('enforcement on: org scope reaches the resolver', () => {
  it('allows a member calling a member-level tool, checked in the caller org', async () => {
    const { tools, ran } = buildSession('tok-member');
    const result = await tools.get('create_task')!({});
    expect(errorCode(result)).toBeNull();
    expect(ran).toEqual(['create_task']);
    expect(resolverCalls).toHaveLength(1);
    expect(resolverCalls[0]).toMatchObject({
      user_id: MEMBER_ID,
      permission_id: 'bam.task.create',
      tool_name: 'create_task',
      scope: { org_id: ORG, project_id: null },
    });
  });

  it('denies a viewer calling a write tool and does not run the handler', async () => {
    const { tools, ran } = buildSession('tok-viewer');
    const result = await tools.get('create_task')!({});
    expect(errorCode(result)).toBe('PERMISSION_DENIED');
    expect(JSON.parse(result.content[0].text).error.permission_id).toBe('bam.task.create');
    expect(ran).toEqual([]);
  });

  it('still lets a viewer use a read tool', async () => {
    const { tools, ran } = buildSession('tok-viewer');
    const result = await tools.get('get_task')!({});
    expect(errorCode(result)).toBeNull();
    expect(ran).toEqual(['get_task']);
  });

  it('forwards a project_id named by the tool input', async () => {
    const { tools } = buildSession('tok-member');
    await tools.get('create_task')!({ project_id: PROJECT });
    expect(resolverCalls[0]!.scope).toEqual({ org_id: ORG, project_id: PROJECT });
  });

  it('ignores a project reference that is not a UUID', async () => {
    const { tools, ran } = buildSession('tok-member');
    await tools.get('create_task')!({ project_id: 'Castaway Rescue' });
    expect(resolverCalls[0]!.scope).toEqual({ org_id: ORG, project_id: null });
    expect(ran).toEqual(['create_task']);
  });
});

// /tools/call acts with a per-execution run credential (Authorization:
// Bearer) and refuses, before any tool code runs, a credential whose org at
// the api is not X-Org-Id. The fixture tokens stand in for run credentials.
describe('enforcement on: Bolt run credential through /tools/call', () => {
  function makeReq(body: unknown, headers: Record<string, string>) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as {
      headers: Record<string, string>;
    } & Readable;
    req.headers = headers;
    return req;
  }

  function makeRes() {
    return {
      statusCode: 0,
      body: '',
      writeHead(status: number) {
        this.statusCode = status;
        return this;
      },
      end(payload: string) {
        this.body = payload;
      },
    };
  }

  async function callThroughRoute(orgHeader: string, token = 'tok-bolt-sa') {
    const ran: string[] = [];
    // Mirrors server.ts: the ephemeral server's gate gets the route's org.
    const createMcpServer: ToolsCallDeps['createMcpServer'] = (apiClient, sessionId, context) => {
      const { server, tools } = createMockServer();
      attachPolicyGate(
        server,
        createPolicyGate({ apiClient, logger, sessionId, orgId: context?.orgId ?? null }),
      );
      registerTaskTools(server, ran);
      const dispatch = async (request: { params: { name: string; arguments?: Record<string, unknown> } }) =>
        tools.get(request.params.name)!(request.params.arguments ?? {});
      return { server: { _requestHandlers: new Map([['tools/call', dispatch]]) } } as unknown as McpServer;
    };
    const res = makeRes();
    await handleToolsCall(
      makeReq({ name: 'create_task', arguments: {} }, {
        'x-internal-secret': INTERNAL_SECRET,
        'x-org-id': orgHeader,
        authorization: `Bearer ${token}`,
      }),
      res as unknown as ServerResponse,
      {
        logger,
        internalSecret: INTERNAL_SECRET,
        apiInternalUrl: API_URL,
        createMcpServer,
      },
    );
    return { res, ran };
  }

  it("checks the call in the automation's org from X-Org-Id", async () => {
    const { res, ran } = await callThroughRoute(ORG);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).isError).toBeFalsy();
    expect(ran).toEqual(['create_task']);
    expect(resolverCalls).toHaveLength(1);
    expect(resolverCalls[0]).toMatchObject({
      user_id: BOLT_SA_ID,
      tool_name: 'create_task',
      scope: { org_id: ORG },
    });
  });

  it('denies when the service account has no role in the automation org', async () => {
    // The key's org is OTHER_ORG and so is X-Org-Id, but the account's only
    // role is in ORG.
    const { res, ran } = await callThroughRoute(OTHER_ORG, 'tok-two-org-sa');
    expect(res.statusCode).toBe(200);
    expect(errorCode(JSON.parse(res.body))).toBe('PERMISSION_DENIED');
    expect(resolverCalls[0]!.scope.org_id).toBe(OTHER_ORG);
    expect(ran).toEqual([]);
  });

  it("refuses a call whose X-Org-Id differs from the credential's org, even with a role there", async () => {
    // The downstream api runs the call in the credential's org (OTHER_ORG),
    // so a Member role in ORG must not authorize it. The route refuses it
    // before any tool or permission check runs.
    const { res, ran } = await callThroughRoute(ORG, 'tok-two-org-sa');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
    expect(ran).toEqual([]);
    expect(resolverCalls).toHaveLength(0);
  });

  it("refuses an org mismatch in 'warn' mode too", async () => {
    process.env.BBB_PERMISSIONS_ENFORCE = 'warn';
    const { res, ran } = await callThroughRoute(ORG, 'tok-two-org-sa');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
    expect(ran).toEqual([]);
  });
});

describe("enforcement on: calls the resolver cannot decide", () => {
  function captureLogger() {
    const lines: { level: string; msg: string; reason?: string }[] = [];
    const log = pino(
      { level: 'warn' },
      {
        write(s: string) {
          const o = JSON.parse(s) as { level: number; msg: string; reason?: string };
          lines.push({ level: o.level >= 50 ? 'error' : 'warn', msg: o.msg, reason: o.reason });
        },
      },
    );
    return { log, lines };
  }

  function buildLoggedSession(token: string, names: string[]) {
    const { server, tools } = createMockServer();
    const ran: string[] = [];
    const { log, lines } = captureLogger();
    attachPolicyGate(
      server,
      createPolicyGate({ apiClient: new ApiClient(API_URL, token, logger), logger: log, sessionId: `l-${token}` }),
    );
    for (const name of names) {
      registerTool(server, {
        name,
        description: `test ${name}`,
        input: {},
        returns: z.object({}).passthrough(),
        handler: async () => {
          ran.push(name);
          return { content: [{ type: 'text', text: '{}' }] };
        },
      });
    }
    return { tools, ran, lines };
  }

  beforeEach(() => resetUnmappedToolWarnings());

  it('blocks the tool when no internal secret is configured', async () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    const saved = process.env.INTERNAL_HELPDESK_SECRET;
    delete process.env.INTERNAL_HELPDESK_SECRET;
    try {
      const { tools, ran, lines } = buildLoggedSession('tok-member', ['create_task']);
      expect(errorCode(await tools.get('create_task')!({}))).toBe('PERMISSION_CHECK_UNAVAILABLE');
      expect(ran).toEqual([]);
      expect(lines).toContainEqual(expect.objectContaining({ level: 'error', reason: 'no_secret' }));
    } finally {
      if (saved !== undefined) process.env.INTERNAL_HELPDESK_SECRET = saved;
    }
  });

  it('blocks the tool when the api refuses the internal secret', async () => {
    process.env.INTERNAL_SERVICE_SECRET = 'w'.repeat(40);
    const { tools, ran, lines } = buildLoggedSession('tok-member', ['create_task']);
    expect(errorCode(await tools.get('create_task')!({}))).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(ran).toEqual([]);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'error', reason: 'rejected' }));
  });

  it('blocks the tool when the resolver is unreachable', async () => {
    process.env.BBB_API_INTERNAL_URL = 'http://unreachable.test';
    const unreachable = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('http://unreachable.test')) throw new Error('connect ECONNREFUSED');
      return fetchStub(input, init);
    });
    vi.stubGlobal('fetch', unreachable);
    const { tools, ran, lines } = buildLoggedSession('tok-member', ['create_task']);
    expect(errorCode(await tools.get('create_task')!({}))).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(ran).toEqual([]);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'error', reason: 'unavailable' }));
  });

  it("lets the tool run with a warning in 'warn' mode when the resolver is unreachable", async () => {
    process.env.BBB_PERMISSIONS_ENFORCE = 'warn';
    process.env.BBB_API_INTERNAL_URL = 'http://unreachable.test';
    const unreachable = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('http://unreachable.test')) throw new Error('connect ECONNREFUSED');
      return fetchStub(input, init);
    });
    vi.stubGlobal('fetch', unreachable);
    const { tools, ran, lines } = buildLoggedSession('tok-member', ['create_task']);
    expect(errorCode(await tools.get('create_task')!({}))).toBeNull();
    expect(ran).toEqual(['create_task']);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'warn', reason: 'unavailable' }));
  });

  it('lets an unmapped tool run and warns once per tool', async () => {
    const { tools, ran, lines } = buildLoggedSession('tok-member', ['tool_without_catalog_entry']);
    await tools.get('tool_without_catalog_entry')!({});
    await tools.get('tool_without_catalog_entry')!({});
    expect(ran).toEqual(['tool_without_catalog_entry', 'tool_without_catalog_entry']);
    expect(lines.filter((l) => l.reason === 'unmapped')).toHaveLength(1);
    expect(resolverCalls).toHaveLength(0);
  });
});

describe('enforcement on: narrowed agent policy uses tool names', () => {
  it('allows tools the policy names and refuses the rest', async () => {
    const { tools, ran } = buildSession('tok-narrow');

    expect(errorCode(await tools.get('create_task')!({}))).toBeNull();
    expect(errorCode(await tools.get('get_task')!({}))).toBeNull();
    expect(ran).toEqual(['create_task', 'get_task']);
    // The resolver was asked with the tool name and agreed.
    expect(resolverCalls.map((c) => c.tool_name)).toEqual(['create_task', 'get_task']);

    expect(errorCode(await tools.get('delete_task')!({}))).toBe('TOOL_NOT_ALLOWED');
    expect(ran).toEqual(['create_task', 'get_task']);
  });
});

describe('enforcement mode is read through env.ts', () => {
  it("defaults to 'warn' when unset or empty", () => {
    expect(readPermissionsEnforceMode({})).toBe('warn');
    expect(readPermissionsEnforceMode({ BBB_PERMISSIONS_ENFORCE: '' })).toBe('warn');
    expect(readPermissionsEnforceMode({ BBB_PERMISSIONS_ENFORCE: ' On ' })).toBe('on');
    expect(readPermissionsEnforceMode({ BBB_PERMISSIONS_ENFORCE: 'off' })).toBe('off');
  });

  it('loadEnv applies the same default and accepts an empty value', () => {
    process.env.BBB_PERMISSIONS_ENFORCE = '';
    expect(loadEnv().BBB_PERMISSIONS_ENFORCE).toBe('warn');
    process.env.BBB_PERMISSIONS_ENFORCE = 'on';
    expect(loadEnv().BBB_PERMISSIONS_ENFORCE).toBe('on');
  });

  it('unset mode consults the resolver but never blocks', async () => {
    delete process.env.BBB_PERMISSIONS_ENFORCE;
    const { tools, ran } = buildSession('tok-viewer');
    const result = await tools.get('create_task')!({});
    expect(errorCode(result)).toBeNull();
    expect(ran).toEqual(['create_task']);
    expect(resolverCalls).toHaveLength(1);
    expect(resolverCalls[0]!.scope.org_id).toBe(ORG);
  });

  it("'off' skips the resolver", async () => {
    process.env.BBB_PERMISSIONS_ENFORCE = 'off';
    const { tools, ran } = buildSession('tok-viewer');
    await tools.get('create_task')!({});
    expect(ran).toEqual(['create_task']);
    expect(resolverCalls).toHaveLength(0);
  });

  it('sends resolver calls to API_INTERNAL_URL when BBB_API_INTERNAL_URL is unset', () => {
    expect(readPermissionsApiUrl({ API_INTERNAL_URL: 'http://api.railway.internal:8080/' })).toBe(
      'http://api.railway.internal:8080',
    );
    expect(
      readPermissionsApiUrl({ BBB_API_INTERNAL_URL: RESOLVER_URL, API_INTERNAL_URL: API_URL }),
    ).toBe(RESOLVER_URL);
  });
});

describe('projectIdFromArgs', () => {
  it('returns a UUID project_id and nothing else', () => {
    expect(projectIdFromArgs({ project_id: PROJECT })).toBe(PROJECT);
    expect(projectIdFromArgs({ project_id: 'not-a-uuid' })).toBeNull();
    expect(projectIdFromArgs({})).toBeNull();
    expect(projectIdFromArgs(undefined)).toBeNull();
  });
});
