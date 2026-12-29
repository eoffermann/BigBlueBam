import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import pino from 'pino';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolve, TOOL_TO_PERMISSION, type PermissionContext } from '@bigbluebam/permissions';
import { ApiClient } from '../src/middleware/api-client.js';
import {
  attachPolicyGate,
  buildPolicyDenialResult,
  checkPermissionViaResolver,
  createPolicyGate,
  registerTool,
  ALWAYS_PERMITTED_TOOLS,
} from '../src/lib/register-tool.js';

/**
 * PolicyGate + register-tool wrapper tests (AGENTIC_TODO §15 Wave 5).
 *
 * These exercise the fail-closed wrapper that gates every tool invocation by
 * a service-account caller. The gate is session-scoped: one gate per McpServer
 * (see apps/mcp-server/src/server.ts). Tests build a mock server, attach a
 * gate built against a mock ApiClient, and drive the tool handler directly.
 */

const logger = pino({ level: 'silent' });

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Minimal mock MCP server that stores the last handler registered per name.
type ToolHandler = (args: Record<string, unknown>) => Promise<any>;

function createMockServer(): { server: McpServer; tools: Map<string, ToolHandler> } {
  const tools = new Map<string, ToolHandler>();
  const server = {
    tool: (name: string, _description: string, _schema: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  return { server, tools };
}

function mockMe(id: string, kind?: string) {
  // register-tool's PolicyGate resolves caller via a single /auth/me call
  // that returns both id and kind. Callers pass kind when they care about
  // the policy check path; omit for tests that only need id resolution.
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ data: kind ? { id, kind } : { id } }),
  });
}

function mockCheckDecision(decision: Record<string, unknown>) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ data: decision }),
  });
}

function mockApiFail(status: number, body: unknown) {
  mockFetch.mockResolvedValueOnce({ ok: false, status, json: async () => body });
}

const AGENT_ID = '99999999-9999-9999-9999-999999999999';
const HUMAN_ID = '88888888-8888-8888-8888-888888888888';

function registerSampleTool(
  server: McpServer,
  name: string,
  body: () => unknown,
): void {
  registerTool(server, {
    name,
    description: `test ${name}`,
    input: {},
    returns: z.object({}).passthrough(),
    handler: async () => ({
      content: [{ type: 'text', text: JSON.stringify(body()) }],
    }),
  });
}

describe('buildPolicyDenialResult', () => {
  it('shapes AGENT_DISABLED with contact', () => {
    const r = buildPolicyDenialResult('banter_post_message', {
      allowed: false,
      reason: 'AGENT_DISABLED',
      agent_user_id: AGENT_ID,
      disabled_at: '2026-04-18T00:00:00Z',
      contact: 'Eddie',
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0]!.text);
    expect(payload.error.code).toBe('AGENT_DISABLED');
    expect(payload.error.agent_user_id).toBe(AGENT_ID);
    expect(payload.error.disabled_at).toBe('2026-04-18T00:00:00Z');
    expect(payload.error.contact).toBe('Eddie');
    expect(payload.error.message).toContain('disabled');
  });

  it('shapes TOOL_NOT_ALLOWED with tool name in the message', () => {
    const r = buildPolicyDenialResult('bond_get_deal', {
      allowed: false,
      reason: 'TOOL_NOT_ALLOWED',
      agent_user_id: AGENT_ID,
      disabled_at: null,
      contact: 'Eddie',
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0]!.text);
    expect(payload.error.code).toBe('TOOL_NOT_ALLOWED');
    expect(payload.error.message).toContain("'bond_get_deal'");
  });
});

describe('ALWAYS_PERMITTED_TOOLS', () => {
  it('covers get_server_info, get_me, agent_heartbeat', () => {
    expect(ALWAYS_PERMITTED_TOOLS.has('get_server_info')).toBe(true);
    expect(ALWAYS_PERMITTED_TOOLS.has('get_me')).toBe(true);
    expect(ALWAYS_PERMITTED_TOOLS.has('agent_heartbeat')).toBe(true);
    expect(ALWAYS_PERMITTED_TOOLS.has('banter_post_message')).toBe(false);
  });
});

describe('register-tool PolicyGate wrapper', () => {
  let server: McpServer;
  let tools: Map<string, ToolHandler>;
  let api: ApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    const mock = createMockServer();
    server = mock.server;
    tools = mock.tools;
    api = new ApiClient('http://localhost:4000', 'test-token', logger);
  });

  it('runs the handler unchanged when NO gate is attached (legacy behavior)', async () => {
    registerSampleTool(server, 'banter_post_message', () => ({ ok: true }));
    const handler = tools.get('banter_post_message')!;
    const result = await handler({});
    expect(result.content[0].text).toContain('"ok":true');
  });

  it('allows a human caller regardless of allowed_tools', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's1' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ ok: true }));

    // Gate resolves caller via a single /auth/me call (which now returns kind).
    mockMe(HUMAN_ID, 'human');

    const handler = tools.get('banter_post_message')!;
    const result = await handler({});
    expect(result.content[0].text).toContain('"ok":true');
    // No check endpoint call for humans.
    const urls = mockFetch.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.includes('/check?tool='))).toBe(false);
  });

  it('always permits core tools even for a service caller', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's2' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'get_server_info', () => ({ name: 'BigBlueBam' }));
    registerSampleTool(server, 'get_me', () => ({ id: AGENT_ID }));
    registerSampleTool(server, 'agent_heartbeat', () => ({ ok: true }));

    // No identity probe should be triggered because ALWAYS_PERMITTED_TOOLS
    // short-circuits the gate BEFORE resolving caller kind.
    const info = await tools.get('get_server_info')!({});
    const me = await tools.get('get_me')!({});
    const hb = await tools.get('agent_heartbeat')!({});
    expect(info.content[0].text).toContain('BigBlueBam');
    expect(me.content[0].text).toContain(AGENT_ID);
    expect(hb.content[0].text).toContain('"ok":true');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('runs a non-core tool for a service caller when the /check endpoint allows it', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's3' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    // Identity resolution (once) + check decision
    mockMe(AGENT_ID, 'service');
    mockCheckDecision({ allowed: true });

    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('"posted":true');
  });

  it('fail-closes with TOOL_NOT_ALLOWED when the check endpoint denies', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's4' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    mockMe(AGENT_ID, 'service');
    mockCheckDecision({
      allowed: false,
      reason: 'TOOL_NOT_ALLOWED',
      agent_user_id: AGENT_ID,
      disabled_at: null,
      contact: 'Eddie',
    });

    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('TOOL_NOT_ALLOWED');
    expect(payload.error.contact).toBe('Eddie');
  });

  it('fail-closes with AGENT_DISABLED when the check endpoint reports disabled', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's5' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    mockMe(AGENT_ID, 'service');
    mockCheckDecision({
      allowed: false,
      reason: 'AGENT_DISABLED',
      agent_user_id: AGENT_ID,
      disabled_at: '2026-04-18T00:00:00Z',
      contact: 'Eddie',
    });

    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('AGENT_DISABLED');
    expect(payload.error.disabled_at).toBe('2026-04-18T00:00:00Z');
  });

  it('fail-closes with AGENT_DISABLED when caller identity resolves to unknown', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's6' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    // /auth/me returns 401 -> caller.id null -> unknown
    mockApiFail(401, { error: { code: 'UNAUTHORIZED' } });

    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('AGENT_DISABLED');
  });

  it('fail-closes when /check returns a non-2xx response', async () => {
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: 's7' });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    mockMe(AGENT_ID, 'service');
    mockApiFail(500, { error: { code: 'INTERNAL_ERROR' } });

    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('AGENT_DISABLED');
  });

  it('caches decisions per tool within TTL', async () => {
    const gate = createPolicyGate({
      apiClient: api,
      logger,
      sessionId: 's8',
      ttlMs: 30_000,
    });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    // First invocation: identity + check endpoint
    mockMe(AGENT_ID, 'service');
    mockCheckDecision({ allowed: true });

    await tools.get('banter_post_message')!({});
    const callsAfterFirst = mockFetch.mock.calls.length;

    // Second invocation: should hit cache, NO new fetch calls (identity and
    // decision both cached under TTL).
    await tools.get('banter_post_message')!({});
    expect(mockFetch.mock.calls.length).toBe(callsAfterFirst);
  });

  it('invalidate() drops the decision cache for the matching agent_user_id', async () => {
    const gate = createPolicyGate({
      apiClient: api,
      logger,
      sessionId: 's9',
      ttlMs: 30_000,
    });
    attachPolicyGate(server, gate);
    registerSampleTool(server, 'banter_post_message', () => ({ posted: true }));

    // First call: identity (1 fetch) + allow decision
    mockMe(AGENT_ID, 'service');
    mockCheckDecision({ allowed: true });
    await tools.get('banter_post_message')!({});

    // Invalidate our agent's cache entry. Identity is NOT dropped (same
    // agent), but decisions are.
    gate.invalidate(AGENT_ID);

    // Second call should re-fetch the decision (identity still cached).
    mockCheckDecision({
      allowed: false,
      reason: 'AGENT_DISABLED',
      agent_user_id: AGENT_ID,
      disabled_at: '2026-04-18T00:00:00Z',
      contact: 'Eddie',
    });
    const result = await tools.get('banter_post_message')!({});
    expect(result.isError).toBe(true);
  });
});

describe('register-tool per-action permission check', () => {
  let server: McpServer;
  let tools: Map<string, ToolHandler>;
  let api: ApiClient;
  let handlerRuns: number;
  const savedEnv = {
    mode: process.env.BBB_PERMISSIONS_ENFORCE,
    secret: process.env.INTERNAL_SERVICE_SECRET,
  };

  function setup(mode: 'warn' | 'on', toolName = 'banter_post_message') {
    process.env.BBB_PERMISSIONS_ENFORCE = mode;
    const gate = createPolicyGate({ apiClient: api, logger, sessionId: `perm-${mode}` });
    attachPolicyGate(server, gate);
    registerTool(server, {
      name: toolName,
      description: 'test',
      input: {},
      returns: z.object({}).passthrough(),
      handler: async () => {
        handlerRuns += 1;
        return { content: [{ type: 'text', text: JSON.stringify({ ran: true }) }] };
      },
    });
    // Human caller: §15 accepts, then the per-action check runs.
    mockMe(HUMAN_ID, 'human');
    return tools.get(toolName)!;
  }

  function errorCode(result: { content: { text: string }[] }): string | undefined {
    return (JSON.parse(result.content[0]!.text) as { error?: { code?: string } }).error?.code;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    const mock = createMockServer();
    server = mock.server;
    tools = mock.tools;
    api = new ApiClient('http://localhost:4000', 'test-token', logger);
    handlerRuns = 0;
    process.env.INTERNAL_SERVICE_SECRET = 'x'.repeat(40);
  });

  afterEach(() => {
    if (savedEnv.mode === undefined) delete process.env.BBB_PERMISSIONS_ENFORCE;
    else process.env.BBB_PERMISSIONS_ENFORCE = savedEnv.mode;
    if (savedEnv.secret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = savedEnv.secret;
  });

  it('on: a resolver network error refuses the tool with PERMISSION_CHECK_UNAVAILABLE', async () => {
    const handler = setup('on');
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(handlerRuns).toBe(0);
  });

  it('on: a resolver 500 refuses the tool with PERMISSION_CHECK_UNAVAILABLE', async () => {
    const handler = setup('on');
    mockApiFail(500, { error: { code: 'INTERNAL' } });
    const result = await handler({});
    expect(errorCode(result)).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(handlerRuns).toBe(0);
  });

  it('on: a rate-limited resolver (429) refuses the tool and reports the rate limit as the reason', async () => {
    const handler = setup('on');
    mockApiFail(429, { error: { code: 'RATE_LIMITED' } });
    const result = await handler({});
    expect(errorCode(result)).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(handlerRuns).toBe(0);
    mockApiFail(429, { error: { code: 'RATE_LIMITED' } });
    const direct = await checkPermissionViaResolver('banter_post_message', HUMAN_ID);
    expect(direct).toMatchObject({ decision: 'unknown', unknownReason: 'rate_limited', status: 429 });
  });

  it('on: a missing internal secret refuses the tool without calling the resolver', async () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    const savedHelpdesk = process.env.INTERNAL_HELPDESK_SECRET;
    delete process.env.INTERNAL_HELPDESK_SECRET;
    try {
      const handler = setup('on');
      const result = await handler({});
      expect(errorCode(result)).toBe('PERMISSION_CHECK_UNAVAILABLE');
      const urls = mockFetch.mock.calls.map((c) => c[0] as string);
      expect(urls.some((u) => u.includes('/internal/permissions/dual-read'))).toBe(false);
    } finally {
      if (savedHelpdesk !== undefined) process.env.INTERNAL_HELPDESK_SECRET = savedHelpdesk;
    }
  });

  it('on: an explicit deny refuses the tool with PERMISSION_DENIED', async () => {
    const handler = setup('on');
    mockCheckDecision({ decision: 'deny' });
    const result = await handler({});
    expect(errorCode(result)).toBe('PERMISSION_DENIED');
    expect(handlerRuns).toBe(0);
  });

  it('on: an allow runs the tool', async () => {
    const handler = setup('on');
    mockCheckDecision({ decision: 'allow' });
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(handlerRuns).toBe(1);
  });

  it('on: a tool with no catalog permission runs (nothing to check)', async () => {
    const handler = setup('on', 'not_a_catalog_tool');
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(handlerRuns).toBe(1);
  });

  it('warn: a resolver network error lets the tool run', async () => {
    const handler = setup('warn');
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(handlerRuns).toBe(1);
  });
});

describe('register-tool per-action check sends the caller org as scope', () => {
  // The resolver grants through org-scope group memberships, so the check
  // must carry the caller's active org. These tests stand the api's
  // dual-read endpoint up with the real resolver over a context where the
  // caller is a Member (or Viewer) of ORG_ID only.
  const ORG_ID = '77777777-7777-4777-8777-777777777777';
  const MEMBER_GROUP = '33333333-3333-4333-8333-333333333333';
  const TOOL = 'banter_post_message';
  const PERMISSION = TOOL_TO_PERMISSION.get(TOOL)!;
  const savedEnv = {
    mode: process.env.BBB_PERMISSIONS_ENFORCE,
    secret: process.env.INTERNAL_SERVICE_SECRET,
  };
  let server: McpServer;
  let tools: Map<string, ToolHandler>;
  let handlerRuns: number;
  let dualReadBodies: Array<{ scope?: { org_id?: string | null } }>;

  function contextFor(granted: boolean): PermissionContext {
    return {
      subject: { id: HUMAN_ID, is_superuser: false, kind: 'human', api_key_scope: null },
      memberships: [{ group_id: MEMBER_GROUP, scope_type: 'org', scope_id: ORG_ID, detached_at: null }],
      account_overrides: [],
      group_defaults: new Map([[`${MEMBER_GROUP}:${PERMISSION}`, granted]]),
    };
  }

  function setup(granted: boolean, meOrg: string | null = ORG_ID) {
    process.env.BBB_PERMISSIONS_ENFORCE = 'on';
    process.env.INTERNAL_SERVICE_SECRET = 'x'.repeat(40);
    const mock = createMockServer();
    server = mock.server;
    tools = mock.tools;
    handlerRuns = 0;
    dualReadBodies = [];
    const api = new ApiClient('http://localhost:4000', 'test-token', logger);
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/auth/me')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { id: HUMAN_ID, kind: 'human', active_org_id: meOrg, org_id: meOrg } }),
        };
      }
      if (String(url).endsWith('/internal/permissions/dual-read')) {
        const body = JSON.parse(String(init?.body)) as {
          permission_id: string;
          scope?: { org_id?: string | null; project_id?: string | null };
        };
        dualReadBodies.push(body);
        const result = resolve(contextFor(granted), body.permission_id, {
          org_id: body.scope?.org_id ?? null,
          project_id: body.scope?.project_id ?? null,
        });
        return { ok: true, status: 200, json: async () => ({ data: { decision: result.decision } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    attachPolicyGate(server, createPolicyGate({ apiClient: api, logger, sessionId: 'perm-scope' }));
    registerTool(server, {
      name: TOOL,
      description: 'test',
      input: {},
      returns: z.object({}).passthrough(),
      handler: async () => {
        handlerRuns += 1;
        return { content: [{ type: 'text', text: JSON.stringify({ ran: true }) }] };
      },
    });
    return tools.get(TOOL)!;
  }

  afterEach(() => {
    mockFetch.mockReset();
    if (savedEnv.mode === undefined) delete process.env.BBB_PERMISSIONS_ENFORCE;
    else process.env.BBB_PERMISSIONS_ENFORCE = savedEnv.mode;
    if (savedEnv.secret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = savedEnv.secret;
  });

  it('on: an org Member is allowed a mapped tool their group grants', async () => {
    const handler = setup(true);
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(handlerRuns).toBe(1);
    expect(dualReadBodies[0]?.scope?.org_id).toBe(ORG_ID);
  });

  it('on: a caller whose org group does not grant the tool is still denied', async () => {
    const handler = setup(false);
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).error.code).toBe('PERMISSION_DENIED');
    expect(handlerRuns).toBe(0);
  });

  it('on: a caller with no active org gets no org grant', async () => {
    const handler = setup(true, null);
    const result = await handler({});
    expect(JSON.parse(result.content[0]!.text).error.code).toBe('PERMISSION_DENIED');
    expect(dualReadBodies[0]?.scope?.org_id).toBeNull();
  });
});
