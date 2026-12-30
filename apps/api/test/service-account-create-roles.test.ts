import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// A service account is an org member that can run as an agent runner and
// receive org events, so viewers and guests cannot create one. Members,
// admins, owners and SuperUsers still can. Checked inline, whatever the
// permissions resolver mode.

const ORG = '11111111-1111-4111-8111-111111111111';
const CALLER = '22222222-2222-4222-8222-222222222222';

const { transaction } = vi.hoisted(() => ({
  transaction: vi.fn(async () => ({
    user: {
      id: '33333333-3333-4333-8333-333333333333',
      display_name: 'helper',
      email: 'svc+helper@system.local',
      created_at: new Date('2026-01-01T00:00:00Z'),
    },
    key: { id: 'key-1', name: 'helper (service account)', scope: 'read_write', project_ids: null },
  })),
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    SESSION_TTL_SECONDS: 604800,
    API_KEY_ROTATION_GRACE_MS: 604800000,
  },
}));
vi.mock('../src/db/index.js', () => ({
  // select answers the per-org active service-account count.
  db: {
    select: vi.fn(() => ({ from: () => ({ where: async () => [{ value: 0 }] }) })),
    insert: vi.fn(),
    update: vi.fn(),
    transaction,
  },
  connection: { end: vi.fn() },
}));
vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => '$argon2id$h'), verify: vi.fn() } }));
vi.mock('../src/services/org.service.js', () => ({
  getOrganizationCached: vi.fn(async () => ({ settings: {} })),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireWebSession: async () => {},
  requireScope: () => async () => {},
}));

async function buildApp(role: string) {
  const app = Fastify();
  // The permissions resolver in warn mode never blocks.
  app.decorate('requireCan', () => async () => {});
  app.decorate('redis', {} as any);
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as any).user = {
      id: CALLER,
      org_id: ORG,
      active_org_id: ORG,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  const { default: routes } = await import('../src/routes/service-account.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

describe('POST /auth/service-accounts by role', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  for (const role of ['viewer', 'guest']) {
    it(`a ${role} cannot create a service account`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: '/auth/service-accounts',
        payload: { name: 'helper', scope: 'read_write' },
      });
      expect(res.statusCode).toBe(403);
      expect(transaction).not.toHaveBeenCalled();
      expect(res.body).not.toContain('bbam_svc_');
      await app.close();
    });
  }

  it.each(['member', 'admin'])('a %s creates a service account', async (role) => {
    const app = await buildApp(role);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/service-accounts',
      payload: { name: 'helper', scope: 'read_write' },
    });
    expect(res.statusCode).toBe(201);
    expect(transaction).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
