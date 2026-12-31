import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PERMISSION_CHECK_UNAVAILABLE,
  checkResolverReachable,
  httpPermissionsPlugin,
  permissionsPlugin,
  type EnforcementMode,
} from '../index.js';
import type { PermissionContext } from '../types.js';

// Collects pino JSON lines so tests can assert on what was logged.
function logCollector() {
  const lines: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const raw of String(chunk).split('\n')) {
        if (!raw.trim()) continue;
        try {
          lines.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          // ignore non-JSON
        }
      }
      cb();
    },
  });
  return { lines, stream };
}

function ctx(isSuperuser: boolean): PermissionContext {
  return {
    subject: { id: 'u1', is_superuser: isSuperuser, kind: 'human', api_key_scope: null },
    memberships: [],
    account_overrides: [],
    group_defaults: new Map(),
  };
}

const PERM = 'bam.task.create';

async function buildInProcess(
  mode: EnforcementMode,
  contextLoader: () => Promise<PermissionContext | null>,
  reportDivergence?: () => unknown,
) {
  const logs = logCollector();
  const app = Fastify({ logger: { level: 'info', stream: logs.stream } });
  await app.register(permissionsPlugin, {
    mode,
    contextLoader,
    reportDivergence: reportDivergence as never,
  });
  app.get('/gated', { preHandler: app.requireCan(PERM) }, async () => ({ ok: true }));
  await app.ready();
  return { app, logs };
}

describe('permissionsPlugin (in-process)', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("on: a context-loader error refuses the request with 503 PERMISSION_CHECK_UNAVAILABLE and logs an error", async () => {
    const built = await buildInProcess('on', async () => {
      throw new Error('database unavailable');
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe(PERMISSION_CHECK_UNAVAILABLE);
    expect(built.logs.lines.some((l) => l.level === 50 && l.event === 'permissions.check_unavailable')).toBe(true);
  });

  it('warn: a context-loader error lets the request through and logs, without throwing', async () => {
    const built = await buildInProcess('warn', async () => {
      throw new Error('database unavailable');
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(built.logs.lines.some((l) => l.event === 'permissions.check_unavailable')).toBe(true);
  });

  it('on: an explicit deny still returns 403 and an allow passes', async () => {
    const denied = await buildInProcess('on', async () => ctx(false));
    app = denied.app;
    expect((await app.inject({ method: 'GET', url: '/gated' })).statusCode).toBe(403);
    await app.close();

    const allowed = await buildInProcess('on', async () => ctx(true));
    app = allowed.app;
    expect((await app.inject({ method: 'GET', url: '/gated' })).statusCode).toBe(200);
  });

  it('warn: a divergence report that throws does not change the response', async () => {
    const built = await buildInProcess('warn', async () => ctx(false), () => {
      throw new Error('insert failed');
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(200);
  });

  it('warn: a divergence report that rejects does not change the response', async () => {
    const built = await buildInProcess('warn', async () => ctx(false), () =>
      Promise.reject(new Error('insert failed')),
    );
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(200);
  });

  it('checkPermission gives the answer requireCan acts on, without replying', async () => {
    const cases: Array<[EnforcementMode, () => Promise<PermissionContext | null>, string]> = [
      ['on', async () => ctx(false), 'deny'],
      ['on', async () => ctx(true), 'allow'],
      ['on', async () => null, 'unauthenticated'],
      [
        'on',
        async () => {
          throw new Error('database unavailable');
        },
        'unavailable',
      ],
      ['warn', async () => ctx(false), 'allow'],
      ['off', async () => ctx(false), 'allow'],
    ];
    for (const [mode, loader, expected] of cases) {
      const inst = Fastify({ logger: false });
      await inst.register(permissionsPlugin, { mode, contextLoader: loader });
      inst.get('/check', async (request) => ({ check: await inst.checkPermission(request, PERM) }));
      const res = await inst.inject({ method: 'GET', url: '/check' });
      expect(res.json()).toEqual({ check: expected });
      await inst.close();
    }
  });

  it('checkPermission with min_role denies a caller below that role in every mode', async () => {
    for (const mode of ['on', 'warn', 'off'] as EnforcementMode[]) {
      for (const [role, superuser, expected] of [
        ['guest', false, 'deny'],
        ['viewer', false, mode === 'on' ? 'deny' : 'allow'],
        ['guest', true, 'allow'],
      ] as const) {
        const inst = Fastify({ logger: false });
        inst.decorateRequest('user', null);
        inst.addHook('onRequest', async (req) => {
          (req as unknown as { user: unknown }).user = { role, is_superuser: superuser };
        });
        // The superuser context allows; ctx(false) denies in 'on'.
        await inst.register(permissionsPlugin, { mode, contextLoader: async () => ctx(superuser) });
        inst.get('/check', async (request) => ({
          check: await inst.checkPermission(request, PERM, { min_role: 'viewer' }),
        }));
        const res = await inst.inject({ method: 'GET', url: '/check' });
        expect({ mode, role, superuser, ...res.json() }).toEqual({ mode, role, superuser, check: expected });
        await inst.close();
      }
    }
  });

  it('canResolve answers false instead of throwing when the context cannot load', async () => {
    const logs = logCollector();
    app = Fastify({ logger: { level: 'info', stream: logs.stream } });
    await app.register(permissionsPlugin, {
      mode: 'on',
      contextLoader: async () => {
        throw new Error('database unavailable');
      },
    });
    const inst = app;
    inst.get('/probe', async (request) => ({ allowed: await inst.canResolve(request, PERM) }));
    const res = await inst.inject({ method: 'GET', url: '/probe' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ allowed: false });
  });
});

// ─────────────────────────────────────────────────────────────────────
// HTTP (satellite) plugin
// ─────────────────────────────────────────────────────────────────────

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function buildHttp(
  mode: EnforcementMode,
  fetchImpl: FetchImpl,
  extra: { internalSecret?: string; selfCheck?: boolean } = {},
) {
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal('fetch', fetchMock);
  const logs = logCollector();
  const app = Fastify({ logger: { level: 'info', stream: logs.stream, base: { service: 'test-api' } } });
  await app.register(httpPermissionsPlugin, {
    mode,
    apiInternalUrl: 'http://api:4000',
    internalSecret: extra.internalSecret ?? 'secret',
    getCaller: () => ({ user_id: '11111111-1111-4111-8111-111111111111', org_id: '22222222-2222-4222-8222-222222222222' }),
    selfCheck: extra.selfCheck ?? false,
  });
  app.get('/items/:id', { preHandler: app.requireCan(PERM) }, async () => ({ ok: true }));
  app.get('/check', async (request) => ({ check: await app.checkPermission(request, PERM) }));
  await app.ready();
  return { app, logs, fetchMock };
}

describe('httpPermissionsPlugin (satellite)', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
    vi.unstubAllGlobals();
  });

  it('on: a network error refuses the request with 503 PERMISSION_CHECK_UNAVAILABLE', async () => {
    const built = await buildHttp('on', async () => {
      throw new TypeError('fetch failed');
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/items/1' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe(PERMISSION_CHECK_UNAVAILABLE);
    expect(built.logs.lines.some((l) => l.level === 50 && l.event === 'permissions.check_unavailable')).toBe(true);
  });

  it('on: a rejected secret (401) or an api error (500) refuses with 503', async () => {
    for (const status of [401, 500]) {
      const built = await buildHttp('on', async () => jsonResponse(status, { error: { code: 'X' } }));
      app = built.app;
      const res = await app.inject({ method: 'GET', url: '/items/1' });
      expect(res.statusCode).toBe(503);
      await app.close();
      app = null;
    }
  });

  it('on: a rate-limited check (429) refuses with 503 and the log names the rate limit', async () => {
    const built = await buildHttp('on', async () => jsonResponse(429, { error: { code: 'RATE_LIMITED' } }));
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/items/1' });
    expect(res.statusCode).toBe(503);
    expect(
      built.logs.lines.some(
        (l) => l.event === 'permissions.check_unavailable' && l.reason === 'rate_limited' && l.status === 429,
      ),
    ).toBe(true);
  });

  it('on: a missing internal secret refuses with 503 without calling the api', async () => {
    const built = await buildHttp('on', async () => jsonResponse(200, { data: { decision: 'allow' } }), {
      internalSecret: '',
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/items/1' });
    expect(res.statusCode).toBe(503);
    expect(built.fetchMock).not.toHaveBeenCalled();
  });

  it('on: an explicit deny returns 403 and an allow passes', async () => {
    const denied = await buildHttp('on', async () => jsonResponse(200, { data: { decision: 'deny' } }));
    app = denied.app;
    expect((await app.inject({ method: 'GET', url: '/items/1' })).statusCode).toBe(403);
    await app.close();
    vi.unstubAllGlobals();

    const allowed = await buildHttp('on', async () => jsonResponse(200, { data: { decision: 'allow' } }));
    app = allowed.app;
    expect((await app.inject({ method: 'GET', url: '/items/1' })).statusCode).toBe(200);
  });

  it('warn: a resolver error lets the request through and logs a warning, without throwing', async () => {
    const built = await buildHttp('warn', async () => {
      throw new TypeError('fetch failed');
    });
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/items/1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(built.logs.lines.some((l) => l.level === 40 && l.event === 'permissions.check_unavailable')).toBe(true);
  });

  it('warn: a deny is recorded but not enforced', async () => {
    const built = await buildHttp('warn', async () => jsonResponse(200, { data: { decision: 'deny' } }));
    app = built.app;
    expect((await app.inject({ method: 'GET', url: '/items/1' })).statusCode).toBe(200);
  });

  it('sends the route method, route path and service name with each check', async () => {
    const built = await buildHttp('warn', async () => jsonResponse(200, { data: { decision: 'allow' } }));
    app = built.app;
    await app.inject({ method: 'GET', url: '/items/42?x=1' });
    const [, init] = built.fetchMock.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.route_method).toBe('GET');
    expect(body.route_path).toBe('/items/:id');
    expect(body.source).toBe('test-api');
    expect(body.permission_id).toBe(PERM);
  });

  it('checkPermission gives the answer requireCan acts on, without replying', async () => {
    const cases: Array<[EnforcementMode, FetchImpl, string]> = [
      ['on', async () => jsonResponse(200, { data: { decision: 'deny' } }), 'deny'],
      ['on', async () => jsonResponse(200, { data: { decision: 'allow' } }), 'allow'],
      ['on', async () => jsonResponse(500, {}), 'unavailable'],
      ['warn', async () => jsonResponse(200, { data: { decision: 'deny' } }), 'allow'],
      ['off', async () => jsonResponse(200, { data: { decision: 'deny' } }), 'allow'],
    ];
    for (const [mode, impl, expected] of cases) {
      const built = await buildHttp(mode, impl);
      app = built.app;
      const res = await app.inject({ method: 'GET', url: '/check' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ check: expected });
      await app.close();
      app = null;
      vi.unstubAllGlobals();
    }
  });

  it('checkPermission with min_role denies a caller below that role in every mode, before asking the api', async () => {
    for (const mode of ['on', 'warn', 'off'] as EnforcementMode[]) {
      for (const [role, expected] of [
        ['guest', 'deny'],
        ['viewer', 'allow'],
      ] as const) {
        const fetchMock = vi.fn(async () => jsonResponse(200, { data: { decision: 'allow' } }));
        vi.stubGlobal('fetch', fetchMock);
        const inst = Fastify({ logger: false });
        inst.decorateRequest('user', null);
        inst.addHook('onRequest', async (req) => {
          (req as unknown as { user: unknown }).user = { role, is_superuser: false };
        });
        await inst.register(httpPermissionsPlugin, {
          mode,
          apiInternalUrl: 'http://api:4000',
          internalSecret: 'secret',
          getCaller: () => ({ user_id: '11111111-1111-4111-8111-111111111111', org_id: '22222222-2222-4222-8222-222222222222' }),
          selfCheck: false,
        });
        inst.get('/check', async (request) => ({
          check: await inst.checkPermission(request, PERM, { min_role: 'viewer' }),
        }));
        const res = await inst.inject({ method: 'GET', url: '/check' });
        expect({ mode, role, ...res.json() }).toEqual({ mode, role, check: expected });
        if (role === 'guest') expect(fetchMock).not.toHaveBeenCalled();
        await inst.close();
        vi.unstubAllGlobals();
      }
    }
  });

  it('startup self-check logs an error when the api rejects the secret', async () => {
    const built = await buildHttp('on', async () => jsonResponse(401, { error: { code: 'UNAUTHORIZED' } }), {
      selfCheck: true,
    });
    app = built.app;
    await vi.waitFor(() => {
      expect(
        built.logs.lines.some(
          (l) => l.event === 'permissions.resolver_self_check' && l.ok === false && l.problem === 'secret_rejected',
        ),
      ).toBe(true);
    });
  });
});

describe('checkResolverReachable', () => {
  afterEach(() => vi.unstubAllGlobals());
  const cfg = { apiInternalUrl: 'http://api:4000', internalSecret: 'secret' };

  it("treats the api's 404 USER_NOT_FOUND as reachable with a valid secret", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(404, { error: { code: 'USER_NOT_FOUND' } })));
    expect(await checkResolverReachable(cfg)).toMatchObject({ ok: true, status: 404 });
  });

  it('reports a rejected secret', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: { code: 'UNAUTHORIZED' } })));
    expect(await checkResolverReachable(cfg)).toMatchObject({ ok: false, problem: 'secret_rejected' });
  });

  it('reports a 404 that did not come from the api as an unexpected status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>not found</html>', { status: 404 })));
    expect(await checkResolverReachable(cfg)).toMatchObject({ ok: false, problem: 'unexpected_status' });
  });

  it('reports an unreachable api', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));
    expect(await checkResolverReachable(cfg)).toMatchObject({ ok: false, problem: 'unreachable' });
  });

  it('reports a missing secret without calling the api', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect(await checkResolverReachable({ ...cfg, internalSecret: '' })).toMatchObject({
      ok: false,
      problem: 'missing_secret',
    });
    expect(f).not.toHaveBeenCalled();
  });
});
