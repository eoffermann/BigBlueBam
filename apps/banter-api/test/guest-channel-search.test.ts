import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';

// Channel search honours the guest role: a guest only finds the public
// channels they are a member of, unless the org lets guests use every public
// channel. Members find every public channel.

const ORG = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const MEMBER = '00000000-0000-0000-0000-00000000bbbb';

const h = vi.hoisted(() => ({
  caller: {} as Record<string, unknown>,
  allowGuestAccess: false,
  where: undefined as unknown,
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/db/index.js', async () => {
  const schema: any = await import('../src/db/schema/index.js');
  function chain(result: () => unknown[]) {
    const obj: any = {};
    obj.then = (resolve: Function, reject?: Function) =>
      Promise.resolve(result()).then(resolve as any, reject as any);
    for (const k of ['orderBy', 'innerJoin', 'leftJoin', 'limit', 'offset']) {
      obj[k] = vi.fn().mockReturnValue(obj);
    }
    obj.where = vi.fn((cond: unknown) => {
      h.where = cond;
      return obj;
    });
    return obj;
  }
  return {
    db: {
      select: vi.fn(() => ({
        from: (t: unknown) => {
          if (t === schema.banterSettings) {
            const c = chain(() => [{ org_id: ORG, allow_guest_access: h.allowGuestAccess }]);
            c.where = vi.fn(() => c);
            return c;
          }
          return chain(() => []);
        },
      })),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));

let app: FastifyInstance;

beforeAll(async () => {
  const { default: searchRoutes } = await import('../src/routes/search.routes.js');
  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    request.user = h.caller as never;
  });
  await app.register(searchRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  const { clearBanterSettingsCache } = await import('../src/services/settings-cache.js');
  clearBanterSettingsCache();
  h.allowGuestAccess = false;
  h.where = undefined;
});

async function search() {
  const res = await app.inject({ method: 'GET', url: '/v1/search/channels?q=town' });
  expect(res.statusCode).toBe(200);
  return new PgDialect().sqlToQuery(h.where as never).sql;
}

describe('GET /v1/search/channels honours the guest role', () => {
  it('a guest does not find public channels they are not a member of', async () => {
    h.caller = { id: GUEST, org_id: ORG, role: 'guest', is_superuser: false };
    expect(await search()).toMatch(/= 'public' AND FALSE/);
  });

  it('a guest finds every public channel when the org allows guest access', async () => {
    h.caller = { id: GUEST, org_id: ORG, role: 'guest', is_superuser: false };
    h.allowGuestAccess = true;
    expect(await search()).toMatch(/= 'public' AND TRUE/);
  });

  it('a member finds every public channel', async () => {
    h.caller = { id: MEMBER, org_id: ORG, role: 'member', is_superuser: false };
    expect(await search()).toMatch(/= 'public' AND TRUE/);
  });
});
