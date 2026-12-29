/**
 * The internal POST /tools/call route runs Bolt automation actions. Every
 * call must act in the automation's org, with a credential bound to that org
 * and to the person the automation acts as (whoever last wrote its actions),
 * never with one shared service-account token.
 *
 * Contract:
 *   - X-Org-Id (the automation org) is required.
 *   - Authorization: Bearer <run credential> is required; the worker obtains
 *     it per execution from the api and it is pinned to (that person, org).
 *   - Before any tool runs, the route confirms with the api that the
 *     credential resolves to the X-Org-Id org (and to X-Actor-Id when sent).
 *   - Every outbound call the tool makes carries that credential and
 *     X-Org-Id, so the api and every satellite act in the same org.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import pino from 'pino';
import { handleToolsCall, type ToolsCallDeps } from '../src/routes/tools-call.js';
import type { ApiClient } from '../src/middleware/api-client.js';
import { outboundAuthHeaders } from '../src/middleware/api-client.js';

const logger = pino({ level: 'silent' });
const SECRET = 'x'.repeat(40);
// The old shared service-account token. The route has no setting for it any
// more; the assertions below check it never appears on an outbound call.
const SHARED_SVC_TOKEN = 'bbam_svc_service_account_of_org_s';
const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const OWNER_A = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const OWNER_B = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';
const RUN_TOKEN_A = 'run_token_for_owner_a_in_org_a';
const RUN_TOKEN_B = 'run_token_for_owner_b_in_org_b';

// What the api answers on GET /auth/me for each run credential.
const IDENTITY_BY_TOKEN: Record<string, { id: string; active_org_id: string }> = {
  [RUN_TOKEN_A]: { id: OWNER_A, active_org_id: ORG_A },
  [RUN_TOKEN_B]: { id: OWNER_B, active_org_id: ORG_B },
  [SHARED_SVC_TOKEN]: { id: 'svc', active_org_id: '05050505-0505-4505-8505-050505050505' },
};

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

function lowerHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

interface Outbound {
  url: string;
  headers: Record<string, string>;
}

/** Stub fetch: answers /auth/me from IDENTITY_BY_TOKEN, records everything else. */
function stubFetch(): { toolCalls: Outbound[]; all: Outbound[] } {
  const toolCalls: Outbound[] = [];
  const all: Outbound[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const headers = lowerHeaders((init?.headers ?? {}) as Record<string, string>);
      const entry = { url: String(url), headers };
      all.push(entry);
      if (String(url).endsWith('/auth/me')) {
        const token = (headers.authorization ?? '').replace(/^Bearer /, '');
        const ident = IDENTITY_BY_TOKEN[token];
        if (!ident) {
          return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }), { status: 401 });
        }
        return new Response(JSON.stringify({ data: { ...ident, kind: 'human' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      toolCalls.push(entry);
      return new Response(JSON.stringify({ data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return { toolCalls, all };
}

/** A stand-in tool that makes one api call and one satellite-style call. */
function makeDeps() {
  const tokensSeen: Array<string | undefined> = [];
  const handler = vi.fn();
  const createMcpServer = vi.fn((apiClient: ApiClient) => {
    tokensSeen.push((apiClient as unknown as { token?: string }).token);
    handler.mockImplementation(async () => {
      await apiClient.post('/v1/some-write', { text: 'from an automation' });
      // Satellite clients (bench, bond, beacon, ...) build their own fetch
      // from the ApiClient's credential via outboundAuthHeaders().
      await fetch('http://bench-api.test/query/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...outboundAuthHeaders(apiClient) },
        body: '{}',
      });
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    return { server: { _requestHandlers: new Map([['tools/call', handler]]) } };
  }) as unknown as ToolsCallDeps['createMcpServer'];

  const deps: ToolsCallDeps = {
    logger,
    internalSecret: SECRET,
    apiInternalUrl: 'http://api.test',
    createMcpServer,
  };
  return { deps, handler, tokensSeen, createMcpServer };
}

async function call(deps: ToolsCallDeps, name: string, headers: Record<string, string>) {
  const res = makeRes();
  await handleToolsCall(
    makeReq({ name, arguments: {} }, { 'x-internal-secret': SECRET, ...headers }),
    res as unknown as ServerResponse,
    deps,
  );
  return res;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('/tools/call acts in the automation org with the owner credential', () => {
  it('runs an org B action with the org B run credential, never the shared service token', async () => {
    const { toolCalls } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'banter_post_message', {
      'x-org-id': ORG_B,
      'x-actor-id': OWNER_B,
      authorization: `Bearer ${RUN_TOKEN_B}`,
    });

    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(toolCalls.length).toBe(2);
    for (const c of toolCalls) {
      expect(c.headers.authorization).toBe(`Bearer ${RUN_TOKEN_B}`);
      expect(c.headers.authorization).not.toBe(`Bearer ${SHARED_SVC_TOKEN}`);
    }
  });

  it('sends X-Org-Id for the automation org on every api and satellite call', async () => {
    const { toolCalls } = stubFetch();
    const { deps } = makeDeps();

    const res = await call(deps, 'bench_query_ad_hoc', {
      'x-org-id': ORG_B,
      authorization: `Bearer ${RUN_TOKEN_B}`,
    });

    expect(res.statusCode).toBe(200);
    expect(toolCalls.map((c) => c.url)).toEqual([
      'http://api.test/v1/some-write',
      'http://bench-api.test/query/preview',
    ]);
    for (const c of toolCalls) {
      expect(c.headers['x-org-id']).toBe(ORG_B);
    }
  });

  it('org A and org B actions do not share one credential', async () => {
    stubFetch();
    const { deps, tokensSeen } = makeDeps();

    const resA = await call(deps, 'create_project', {
      'x-org-id': ORG_A,
      authorization: `Bearer ${RUN_TOKEN_A}`,
    });
    const resB = await call(deps, 'create_project', {
      'x-org-id': ORG_B,
      authorization: `Bearer ${RUN_TOKEN_B}`,
    });

    expect(resA.statusCode).toBe(200);
    expect(resB.statusCode).toBe(200);
    expect(tokensSeen).toEqual([RUN_TOKEN_A, RUN_TOKEN_B]);
  });

  it('refuses a credential that belongs to a different org than X-Org-Id, before any tool runs', async () => {
    const { toolCalls } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'create_project', {
      'x-org-id': ORG_B,
      authorization: `Bearer ${RUN_TOKEN_A}`,
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
    expect(handler).not.toHaveBeenCalled();
    expect(toolCalls).toHaveLength(0);
  });

  it('refuses when the credential resolves to a different actor than X-Actor-Id', async () => {
    const { toolCalls } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'create_project', {
      'x-org-id': ORG_B,
      'x-actor-id': OWNER_A,
      authorization: `Bearer ${RUN_TOKEN_B}`,
    });

    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(toolCalls).toHaveLength(0);
  });

  it('refuses a call without a run credential and makes no upstream call', async () => {
    const { all } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'banter_post_message', { 'x-org-id': ORG_B });

    expect(res.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    expect(all).toHaveLength(0);
  });

  it('refuses a call without X-Org-Id and makes no upstream call', async () => {
    const { all } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'list_projects', { authorization: `Bearer ${RUN_TOKEN_B}` });

    expect(res.statusCode).toBe(400);
    expect(handler).not.toHaveBeenCalled();
    expect(all).toHaveLength(0);
  });

  it('refuses a credential the api does not recognize', async () => {
    const { toolCalls } = stubFetch();
    const { deps, handler } = makeDeps();

    const res = await call(deps, 'list_projects', {
      'x-org-id': ORG_B,
      authorization: 'Bearer not-a-real-token',
    });

    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(toolCalls).toHaveLength(0);
  });
});
