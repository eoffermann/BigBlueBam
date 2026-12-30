import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// A guest may only start a DM or group DM with people they already share a
// channel with as explicit members. Members are unaffected, and an existing
// DM a member opened with the guest still opens for the guest.

const ORG = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const MEMBER = '00000000-0000-0000-0000-00000000bbbb';
const COLLEAGUE = '00000000-0000-0000-0000-00000000cccc';
const STRANGER = '00000000-0000-0000-0000-00000000dddd';

const h = vi.hoisted(() => ({
  caller: { id: '', org_id: '', role: 'member', is_superuser: false } as Record<string, unknown>,
  /** user ids the guest shares a channel with (answer to selectDistinct) */
  shared: [] as string[],
  existingDm: false,
  inserts: [] as unknown[],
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

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user: unknown }) => {
    request.user = h.caller;
  },
  requireScope: () => async () => {},
}));

vi.mock('../src/services/org-permissions-bridge.js', () => ({
  getEffectiveBanterPermissions: async () => ({ members_can_create_group_dms: true }),
}));

vi.mock('../src/db/index.js', async () => {
  const schema: any = await import('../src/db/schema/index.js');
  function chain(result: () => unknown[]) {
    const obj: any = {};
    obj.then = (resolve: Function, reject?: Function) =>
      Promise.resolve(result()).then(resolve as any, reject as any);
    for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit', 'values', 'onConflictDoNothing']) {
      obj[k] = vi.fn().mockReturnValue(obj);
    }
    obj.returning = vi.fn(async () => [{ id: 'new-channel', type: 'dm' }]);
    return obj;
  }
  const users = () => [
    { id: MEMBER, is_active: true, org_id: ORG, display_name: 'Member' },
    { id: COLLEAGUE, is_active: true, org_id: ORG, display_name: 'Colleague' },
    { id: STRANGER, is_active: true, org_id: ORG, display_name: 'Stranger' },
    { id: GUEST, is_active: true, org_id: ORG, display_name: 'Guest' },
  ];
  return {
    db: {
      select: vi.fn(() => ({
        from: (t: unknown) => {
          if (t === schema.users) return chain(users);
          if (t === schema.banterChannelMemberships) {
            return chain(() => (h.existingDm ? [{ channel_id: 'dm-1', user_id: MEMBER }] : []));
          }
          if (t === schema.banterChannels) return chain(() => [{ id: 'dm-1', type: 'dm' }]);
          return chain(() => []);
        },
      })),
      selectDistinct: vi.fn(() => ({
        from: () => chain(() => h.shared.map((user_id) => ({ user_id }))),
      })),
      insert: vi.fn(() => {
        h.inserts.push(1);
        return chain(() => []);
      }),
      update: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});

async function buildApp() {
  const { default: dmRoutes } = await import('../src/routes/dm.routes.js');
  const app = Fastify();
  app.decorateRequest('user', null);
  app.decorate('requireCan', () => async () => {});
  await app.register(dmRoutes);
  await app.ready();
  return app;
}

beforeEach(() => {
  h.shared = [];
  h.existingDm = false;
  h.inserts.length = 0;
});

function asGuest() {
  h.caller = { id: GUEST, org_id: ORG, role: 'guest', is_superuser: false };
}

describe('Banter DMs honour the guest role', () => {
  it('a guest cannot start a DM with someone they share no channel with', async () => {
    asGuest();
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/dm', payload: { user_id: STRANGER } });
    expect(res.statusCode).toBe(403);
    expect(h.inserts).toHaveLength(0);
    await app.close();
  });

  it('a guest cannot start a group DM that includes a stranger', async () => {
    asGuest();
    h.shared = [COLLEAGUE];
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/group-dm',
      payload: { user_ids: [COLLEAGUE, STRANGER] },
    });
    expect(res.statusCode).toBe(403);
    expect(h.inserts).toHaveLength(0);
    await app.close();
  });

  // Allowed paths.
  it('a guest can start a DM with someone they share a channel with', async () => {
    asGuest();
    h.shared = [COLLEAGUE];
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/dm', payload: { user_id: COLLEAGUE } });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it('a guest can open a DM a member already started with them', async () => {
    asGuest();
    h.existingDm = true;
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/dm', payload: { user_id: MEMBER } });
    expect(res.statusCode).toBe(200);
    expect(h.inserts).toHaveLength(0);
    await app.close();
  });

  it('a member can still start a DM with anyone in the org', async () => {
    h.caller = { id: MEMBER, org_id: ORG, role: 'member', is_superuser: false };
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/dm', payload: { user_id: GUEST } });
    expect(res.statusCode).toBe(201);
    await app.close();
  });
});
