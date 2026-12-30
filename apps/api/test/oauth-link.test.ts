import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Linking an OAuth identity to an account takes the external id from the
// provider, never from the request body:
//  - POST /auth/oauth/:provider/link starts an authorize round-trip whose
//    state is bound to the signed-in user, and writes no link itself;
//  - API keys (any scope), device sessions and impersonating SuperUsers
//    cannot start a link;
//  - the callback for a link state links the provider's own user id to the
//    user bound in the state, only when that same user is signed in with a
//    web session (not impersonated), and refuses an id already linked
//    elsewhere.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, PUBLIC_URL: 'http://localhost/b3' } };
});
vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => '$argon2id$x'), verify: vi.fn() } }));
vi.mock('../src/services/role-resolver.js', () => ({ setUserOrgRole: vi.fn() }));
vi.mock('../src/services/priorities.service.js', () => ({ seedDefaultPriorities: vi.fn() }));

const { state } = vi.hoisted(() => ({
  state: {
    user: null as Record<string, unknown> | null,
    authMethod: 'session' as string | null,
    isImpersonating: false,
  },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));

import { calls, resetMockDb, setRows } from './helpers/table-mock-db.js';

const USER = '00000000-0000-4000-8000-00000000aaaa';
const OTHER = '00000000-0000-4000-8000-00000000bbbb';
const redisStore = new Map<string, string>();
const redis = {
  get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
  set: vi.fn(async (k: string, v: string) => {
    redisStore.set(k, v);
    return 'OK';
  }),
  del: vi.fn(async (k: string) => {
    redisStore.delete(k);
    return 1;
  }),
};

async function buildApp(): Promise<FastifyInstance> {
  const { default: oauthRoutes } = await import('../src/routes/oauth.routes.js');
  const app = Fastify();
  app.decorateRequest('user', null);
  app.decorateRequest('authMethod', null);
  app.decorateRequest('isImpersonating', false);
  // Stands in for the global auth plugin: every route sees the current caller.
  app.addHook('preHandler', async (request: any) => {
    request.user = state.user;
    request.authMethod = state.user ? state.authMethod : null;
    request.isImpersonating = state.isImpersonating;
  });
  app.decorate('redis', redis as never);
  await app.register(oauthRoutes);
  await app.ready();
  return app;
}

function linkInserts() {
  return calls.filter((c) => c.op === 'insert' && c.table === 'oauth_user_links');
}

beforeEach(() => {
  resetMockDb();
  redisStore.clear();
  redis.set.mockClear();
  state.user = { id: USER, org_id: 'org', active_org_id: 'org', role: 'owner', is_superuser: false, api_key_scope: null };
  state.authMethod = 'session';
  state.isImpersonating = false;
  setRows('oauth_providers', [
    {
      id: 'prov-gh',
      provider_name: 'github',
      client_id: 'cid',
      client_secret: 'not-a-real-secret',
      authorization_url: 'https://github.example/login/oauth/authorize',
      token_url: 'https://github.example/login/oauth/access_token',
      user_info_url: 'https://api.github.example/user',
      scopes: 'read:user user:email',
      enabled: true,
    },
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /auth/oauth/:provider/link', () => {
  it('ignores a body external_id and writes no link', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/oauth/github/link',
      payload: { external_id: '583231', external_email: 'someone@example.test' },
    });
    await app.close();
    expect(res.statusCode).not.toBe(201);
    expect(linkInserts()).toHaveLength(0);
  });

  it('returns an authorize URL whose state is bound to the signed-in user', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/oauth/github/link', payload: {} });
    await app.close();
    expect(res.statusCode).toBe(200);
    const { authorization_url, state: st } = res.json().data;
    expect(new URL(authorization_url).searchParams.get('state')).toBe(st);
    const stored = JSON.parse(redisStore.get(`oauth:state:${st}`) ?? '{}');
    expect(stored.link_user_id).toBe(USER);
    expect(stored.provider).toBe('github');
  });

  it('refuses API keys of every scope', async () => {
    for (const scope of ['read', 'read_write', 'admin']) {
      state.user = { ...state.user!, api_key_scope: scope };
      state.authMethod = 'api_key';
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/oauth/github/link',
        payload: { external_id: '424242', external_email: 'x@example.test' },
      });
      await app.close();
      expect(res.statusCode).toBe(403);
    }
    expect(linkInserts()).toHaveLength(0);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('refuses device sessions', async () => {
    state.authMethod = 'device';
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/oauth/github/link', payload: {} });
    await app.close();
    expect(res.statusCode).toBe(403);
  });

  it('refuses a SuperUser who is impersonating another account', async () => {
    state.isImpersonating = true;
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/oauth/github/link', payload: {} });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('POST /auth/oauth/:provider/callback for a link state', () => {
  function stubProvider(profileId: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('access_token')) {
          return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: profileId, email: 'me@example.test', login: 'me' }), { status: 200 });
      }),
    );
  }

  async function startLink(app: FastifyInstance): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/auth/oauth/github/link', payload: {} });
    return res.json().data.state as string;
  }

  async function callbackAs(
    caller: { user: Record<string, unknown> | null; authMethod?: string; isImpersonating?: boolean },
    profileId: string,
  ) {
    stubProvider(profileId);
    const app = await buildApp();
    // USER starts the link in their own web session.
    state.user = { id: USER, org_id: 'org', active_org_id: 'org', role: 'owner', is_superuser: false, api_key_scope: null };
    state.authMethod = 'session';
    state.isImpersonating = false;
    const st = await startLink(app);
    state.user = caller.user;
    state.authMethod = caller.authMethod ?? 'session';
    state.isImpersonating = caller.isImpersonating ?? false;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/oauth/github/callback',
      payload: { code: 'c', state: st },
    });
    await app.close();
    return res;
  }

  it('refuses a callback with no signed-in user', async () => {
    const res = await callbackAs({ user: null }, '901');
    expect(res.statusCode).toBe(403);
    expect(linkInserts()).toHaveLength(0);
  });

  it('refuses a callback from a different signed-in user', async () => {
    const res = await callbackAs({ user: { ...state.user!, id: OTHER } }, '902');
    expect(res.statusCode).toBe(403);
    expect(linkInserts()).toHaveLength(0);
  });

  it('refuses a callback authenticated with an API key or a device session', async () => {
    for (const authMethod of ['api_key', 'device']) {
      const res = await callbackAs({ user: { ...state.user!, id: USER }, authMethod }, '903');
      expect(res.statusCode).toBe(403);
    }
    expect(linkInserts()).toHaveLength(0);
  });

  it('refuses a callback while impersonating', async () => {
    const res = await callbackAs({ user: { ...state.user!, id: USER }, isImpersonating: true }, '904');
    expect(res.statusCode).toBe(403);
    expect(linkInserts()).toHaveLength(0);
  });

  it('links the provider user id to the user bound in the state', async () => {
    stubProvider('777');
    const app = await buildApp();
    const st = await startLink(app);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/oauth/github/callback',
      payload: { code: 'c', state: st },
    });
    await app.close();
    expect(res.statusCode).toBe(201);
    const inserts = linkInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values).toMatchObject({ user_id: USER, provider_name: 'github', external_id: '777' });
    // A link round-trip never signs anyone in.
    expect(calls.some((c) => c.op === 'insert' && c.table === 'sessions')).toBe(false);
  });

  it('refuses an external id already linked to another user', async () => {
    stubProvider('888');
    setRows('oauth_user_links', [{ id: 'l1', user_id: OTHER, provider_name: 'github', external_id: '888' }]);
    const app = await buildApp();
    const st = await startLink(app);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/oauth/github/callback',
      payload: { code: 'c', state: st },
    });
    await app.close();
    expect(res.statusCode).toBe(409);
    expect(linkInserts()).toHaveLength(0);
  });
});

describe('OAuth upstream requests use the outbound guard', () => {
  function providerWith(token_url: string, user_info_url = 'https://api.github.example/user') {
    setRows('oauth_providers', [
      {
        id: 'prov-gh',
        provider_name: 'github',
        client_id: 'cid',
        client_secret: 'not-a-real-secret',
        authorization_url: 'https://github.example/login/oauth/authorize',
        token_url,
        user_info_url,
        scopes: 'read:user user:email',
        enabled: true,
      },
    ]);
  }

  async function runCallback(): Promise<number> {
    const app = await buildApp();
    const st = (await app.inject({ method: 'POST', url: '/auth/oauth/github/link', payload: {} })).json().data
      .state as string;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/oauth/github/callback',
      payload: { code: 'c', state: st },
    });
    await app.close();
    return res.statusCode;
  }

  it.each([
    'http://github.example/login/oauth/access_token',
    'https://github.example:8443/login/oauth/access_token',
    'https://169.254.169.254/latest/meta-data/',
    'https://minio/token',
  ])('never sends the client secret to %s', async (tokenUrl) => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    providerWith(tokenUrl);
    expect(await runCallback()).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(linkInserts()).toHaveLength(0);
  });

  it('does not follow a redirect from the token endpoint', async () => {
    const fetchSpy = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/steal' } }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    expect(await runCallback()).toBe(502);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual');
  });

  it('refuses a user-info URL on an internal host after a good token exchange', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ access_token: 'at' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    providerWith('https://github.example/login/oauth/access_token', 'https://api.railway.internal/user');
    expect(await runCallback()).toBe(502);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
