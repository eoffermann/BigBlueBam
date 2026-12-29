// Bolt automation actions run as the person who last wrote them, in the
// automation org.
//
// processBoltExecuteJob must:
//   - refuse a job whose org is not the automation's org (no tool runs);
//   - get a run credential for this execution from the api before any tool
//     runs, and refuse to run tools when the api declines;
//   - call mcp-server /tools/call with that credential, X-Org-Id set to the
//     automation org and X-Actor-Id set to the user the api named;
//   - revoke the credential when the execution ends.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { SQL } from 'drizzle-orm';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = '11111111-1111-4111-8111-111111111111';
const AUTOMATION = '22222222-2222-4222-8222-222222222222';
const EXECUTION = '33333333-3333-4333-8333-333333333333';
const KEY_1 = '44444444-4444-4444-8444-444444444444';
const KEY_2 = '55555555-5555-4555-8555-555555555555';

const state = vi.hoisted(() => ({
  automation: null as Record<string, unknown> | null,
  actions: [] as Array<Record<string, unknown>>,
  executed: [] as string[],
}));

/** Flatten a drizzle sql`` object into text + params for assertions. */
function flatten(q: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (node instanceof SQL) {
      for (const c of node.queryChunks) walk(c);
    } else if (node && typeof node === 'object' && Array.isArray((node as { value?: unknown }).value)) {
      parts.push(((node as { value: string[] }).value).join(''));
    } else {
      parts.push(String(node));
    }
  };
  walk(q);
  return parts.join('');
}

vi.mock('../src/utils/db.js', () => {
  const chain = () => {
    const c = {
      from: () => c,
      where: () => c,
      limit: async () => (state.automation ? [state.automation] : []),
      orderBy: async () => state.actions,
    };
    return c;
  };
  return {
    getDb: () => ({
      select: () => chain(),
      execute: async (q: unknown) => {
        const text = flatten(q);
        state.executed.push(text);
        if (text.includes('count(*)')) return [{ cnt: 0 }];
        return [];
      },
    }),
  };
});

const { processBoltExecuteJob } = await import('../src/jobs/bolt-execute.job.js');

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function lower(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let seen: Seen[];
let mintResponses: Array<() => Response>;

function stubFetch() {
  seen = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const entry: Seen = {
        method: init?.method ?? 'GET',
        url: u,
        headers: lower((init?.headers ?? {}) as Record<string, string>),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      seen.push(entry);
      if (u.endsWith('/internal/bolt/run-credential') && entry.method === 'POST') {
        const next = mintResponses.shift();
        return next ? next() : json(500, { error: { message: 'no mint response queued' } });
      }
      if (u.includes('/internal/bolt/run-credential/') && entry.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/tools/call')) {
        return json(200, { content: [{ type: 'text', text: 'ok' }] });
      }
      return json(404, {});
    }),
  );
}

function minted(keyId: string, token: string, expiresInMs = 15 * 60_000) {
  return () =>
    json(201, {
      data: {
        token,
        key_id: keyId,
        expires_at: new Date(Date.now() + expiresInMs).toISOString(),
        user_id: OWNER,
        org_id: ORG_A,
        scope: 'read_write',
      },
    });
}

function action(sort: number, tool: string) {
  return {
    id: `act-${sort}`,
    automation_id: AUTOMATION,
    sort_order: sort,
    mcp_tool: tool,
    parameters: { name: 'from an automation' },
    on_error: 'stop',
    retry_count: 0,
    retry_delay_ms: 100,
  };
}

function job(orgId: string): Job {
  return {
    id: 'job-1',
    data: {
      execution_id: EXECUTION,
      automation_id: AUTOMATION,
      event_payload: {},
      event_source: 'bam',
      event_type: 'task.created',
      org_id: orgId,
      actor_id: OWNER,
      actor_type: 'user',
      chain_depth: 0,
    },
  } as unknown as Job;
}

const toolCalls = () => seen.filter((s) => s.url.endsWith('/tools/call'));
const mintCalls = () =>
  seen.filter((s) => s.url.endsWith('/internal/bolt/run-credential') && s.method === 'POST');
const revokeCalls = () => seen.filter((s) => s.method === 'DELETE');

beforeEach(() => {
  process.env.INTERNAL_SERVICE_SECRET = 'i'.repeat(40);
  process.env.API_INTERNAL_URL = 'http://api.test';
  process.env.MCP_INTERNAL_URL = 'http://mcp.test';
  state.automation = {
    id: AUTOMATION,
    org_id: ORG_A,
    name: 'Make a project',
    max_chain_depth: 5,
    created_by: OWNER,
    template_strict: false,
    notify_owner_on_failure: false,
  };
  state.actions = [action(0, 'create_project')];
  state.executed = [];
  mintResponses = [];
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Bolt execution acts as the automation owner in the automation org', () => {
  it('gets a run credential for the automation and calls the tool with it in the automation org', async () => {
    mintResponses.push(minted(KEY_1, 'tok-1'));

    await processBoltExecuteJob(job(ORG_A) as never, logger);

    expect(mintCalls()).toHaveLength(1);
    // The credential is asked for this execution, so the api can check that
    // it is running.
    expect(mintCalls()[0]!.body).toEqual({
      automation_id: AUTOMATION,
      org_id: ORG_A,
      execution_id: EXECUTION,
    });
    expect(mintCalls()[0]!.headers['x-internal-service-secret']).toBe('i'.repeat(40));

    expect(toolCalls()).toHaveLength(1);
    const call = toolCalls()[0]!;
    expect(call.url).toBe('http://mcp.test/tools/call');
    expect(call.headers.authorization).toBe('Bearer tok-1');
    expect(call.headers['x-org-id']).toBe(ORG_A);
    expect(call.headers['x-actor-id']).toBe(OWNER);

    // The credential is revoked once the execution is over.
    expect(revokeCalls().map((s) => s.url)).toEqual([
      `http://api.test/internal/bolt/run-credential/${KEY_1}`,
    ]);
    expect(state.executed.some((t) => t.includes("SET status = ") && t.includes('success'))).toBe(true);
  });

  it('does not run any tool when the job org is not the automation org', async () => {
    mintResponses.push(minted(KEY_1, 'tok-1'));

    await processBoltExecuteJob(job(ORG_B) as never, logger);

    expect(toolCalls()).toHaveLength(0);
    expect(mintCalls()).toHaveLength(0);
    expect(state.executed.some((t) => t.includes('failed'))).toBe(true);
  });

  it('does not run any tool when the api declines the run credential', async () => {
    mintResponses.push(() =>
      json(403, {
        error: {
          code: 'RUN_AS_USER_NOT_MEMBER',
          message:
            'The person who last changed this automation is no longer a member of its org, so its actions do not run.',
        },
      }),
    );

    await processBoltExecuteJob(job(ORG_A) as never, logger);

    expect(toolCalls()).toHaveLength(0);
    const failure = state.executed.find((t) => t.includes('failed'));
    expect(failure).toBeDefined();
    expect(failure).toContain('no longer a member');
  });

  it('tells an owner who opted in when the api declines the run credential', async () => {
    state.automation = { ...state.automation!, notify_owner_on_failure: true };
    mintResponses.push(() =>
      json(403, {
        error: {
          code: 'RUN_AS_USER_INACTIVE',
          message: 'The person who last changed this automation is deactivated, so its actions do not run.',
        },
      }),
    );

    await processBoltExecuteJob(job(ORG_A) as never, logger);

    expect(toolCalls()).toHaveLength(0);
    const notice = state.executed.find((t) => t.includes('INSERT INTO notifications'));
    expect(notice).toBeDefined();
    expect(notice).toContain(OWNER);
    expect(notice).toContain('bolt_execution_failed');
    expect(notice).toContain('is deactivated');
  });

  it('sends no notification for a declined credential when the owner did not opt in', async () => {
    mintResponses.push(() => json(403, { error: { code: 'RUN_AS_USER_INACTIVE', message: 'no' } }));

    await processBoltExecuteJob(job(ORG_A) as never, logger);

    expect(state.executed.some((t) => t.includes('INSERT INTO notifications'))).toBe(false);
  });

  it('gets a fresh credential before a step when the current one is about to expire', async () => {
    state.actions = [action(0, 'create_project'), action(1, 'list_projects')];
    // First credential expires in 30 s, inside the refresh margin.
    mintResponses.push(minted(KEY_1, 'tok-1', 30_000), minted(KEY_2, 'tok-2'));

    await processBoltExecuteJob(job(ORG_A) as never, logger);

    expect(toolCalls().map((c) => c.headers.authorization)).toEqual(['Bearer tok-2', 'Bearer tok-2']);
    expect(revokeCalls().map((s) => s.url.split('/').pop())).toEqual([KEY_1, KEY_2]);
  });
});
