import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// POST /auth/service-accounts: the creator picks the account's org role
// (default member). It is never above the creator's own role, an admin-role
// account needs an org owner, and viewers and guests cannot create service
// accounts at all.

const ORG = '37373737-3737-4373-8373-373737373737';
const CALLER = '38383838-3838-4383-8383-383838383838';

const h = vi.hoisted(() => ({
  setUserOrgRole: vi.fn(async () => undefined),
  accountRole: vi.fn(async (): Promise<string | null> => 'member'),
  orgSettings: vi.fn((): Record<string, unknown> => ({})),
}));

vi.mock('../../src/env.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { env: { ...m.testEnv, API_KEY_ROTATION_GRACE_MS: 1000 } };
});
vi.mock('../../src/db/index.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
}));
vi.mock('../../src/services/role-resolver.js', () => ({
  setUserOrgRole: h.setUserOrgRole,
  resolveUserOrgRole: h.accountRole,
  resolveOrgUserRoles: vi.fn(async () => new Map()),
}));
vi.mock('../../src/services/org.service.js', () => ({
  // Default org settings: members_can_create_api_keys = true.
  getOrganizationCached: vi.fn(async () => ({ id: ORG, settings: h.orgSettings() })),
}));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireWebSession: async () => undefined,
  requireScope: () => async () => undefined,
}));

import { resetMockDb, setRows, writes } from '../helpers/table-mock-db.js';
import serviceAccountRoutes from '../../src/routes/service-account.routes.js';

const apps: Record<string, FastifyInstance> = {};

async function buildApp(role: string) {
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {} as never);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = {
      id: CALLER,
      org_id: ORG,
      active_org_id: ORG,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  await app.register(serviceAccountRoutes);
  await app.ready();
  return app;
}

beforeAll(async () => {
  for (const role of ['guest', 'viewer', 'member', 'admin', 'owner']) apps[role] = await buildApp(role);
});
afterAll(async () => {
  for (const app of Object.values(apps)) await app.close();
});
beforeEach(() => {
  resetMockDb();
  h.setUserOrgRole.mockClear();
  h.accountRole.mockReset();
  h.accountRole.mockResolvedValue('member');
  h.orgSettings.mockReset();
  h.orgSettings.mockReturnValue({});
});

function create(role: string, payload: Record<string, unknown>) {
  return apps[role]!.inject({ method: 'POST', url: '/auth/service-accounts', payload });
}

function grantedRoles(): unknown[] {
  return h.setUserOrgRole.mock.calls.map((c) => (c as unknown[])[2]);
}

describe('service account org role', () => {
  it.each(['guest', 'viewer'])('a %s cannot create a service account', async (role) => {
    const res = await create(role, { name: 'helper', scope: 'read' });
    expect(res.statusCode).toBe(403);
    expect(grantedRoles()).toEqual([]);
  });

  it('a member gets a member-role account by default', async () => {
    const res = await create('member', { name: 'helper', scope: 'read_write' });
    expect(res.statusCode).toBe(201);
    expect(grantedRoles()).toEqual(['member']);
    expect((res.json() as { data: { role: string } }).data.role).toBe('member');
  });

  it('a member can choose a viewer-role account', async () => {
    const res = await create('member', { name: 'reader', scope: 'read', role: 'viewer' });
    expect(res.statusCode).toBe(201);
    expect(grantedRoles()).toEqual(['viewer']);
  });

  it('a member cannot create an admin-role account', async () => {
    const res = await create('member', { name: 'helper', scope: 'read_write', role: 'admin' });
    expect(res.statusCode).toBe(403);
    expect(grantedRoles()).toEqual([]);
  });

  it('an admin cannot create an admin-role account', async () => {
    const res = await create('admin', { name: 'helper', scope: 'read_write', role: 'admin' });
    expect(res.statusCode).toBe(403);
    expect(grantedRoles()).toEqual([]);
  });

  it('an owner creates an admin-role account', async () => {
    const res = await create('owner', { name: 'helper', scope: 'read_write', role: 'admin' });
    expect(res.statusCode).toBe(201);
    expect(grantedRoles()).toEqual(['admin']);
  });

  it('owner is never a service account role', async () => {
    const res = await create('owner', { name: 'helper', scope: 'read_write', role: 'owner' });
    expect(res.statusCode).toBe(400);
    expect(grantedRoles()).toEqual([]);
  });

  it('a member cannot create an account while the org turns off member keys', async () => {
    h.orgSettings.mockReturnValue({ permissions: { members_can_create_api_keys: false } });
    const res = await create('member', { name: 'helper', scope: 'read_write' });
    expect(res.statusCode).toBe(403);
    expect(grantedRoles()).toEqual([]);
  });
});

// POST /auth/service-accounts/:id/rotate: a creator who is not an org admin
// rotates only within the limits they would have to create the account
// today (their current role, the account's role, the key scope and the
// org's member settings). Org admins and owners rotate any account.
describe('service account key rotation', () => {
  const SVC = '39393939-3939-4393-8393-393939393939';
  const OTHER_CREATOR = '3a393939-3939-4393-8393-393939393939';

  function seed(opts: { createdBy?: string; scope?: string } = {}) {
    setRows('users', [
      { id: SVC, org_id: ORG, kind: 'service', display_name: 'helper', created_by: opts.createdBy ?? CALLER },
    ]);
    // The account is still a member of the org (rotation refuses a removed one).
    setRows('organization_memberships', [{ org_id: ORG }]);
    setRows('api_keys', [
      {
        id: 'key-1',
        user_id: SVC,
        org_id: ORG,
        name: 'helper',
        scope: opts.scope ?? 'read_write',
        project_ids: null,
        expires_at: null,
      },
    ]);
  }

  function rotate(role: string) {
    return apps[role]!.inject({ method: 'POST', url: `/auth/service-accounts/${SVC}/rotate` });
  }

  function keysMinted() {
    return writes('insert', 'api_keys').length;
  }

  it.each(['viewer', 'guest'])('a creator who is now a %s cannot rotate the key', async (role) => {
    seed();
    const res = await rotate(role);
    expect(res.statusCode).toBe(403);
    expect(keysMinted()).toBe(0);
  });

  it('a member cannot rotate an admin-role account they created as an owner', async () => {
    seed();
    h.accountRole.mockResolvedValue('admin');
    const res = await rotate('member');
    expect(res.statusCode).toBe(403);
    expect(keysMinted()).toBe(0);
  });

  it('a member cannot rotate an admin-scope key', async () => {
    seed({ scope: 'admin' });
    const res = await rotate('member');
    expect(res.statusCode).toBe(403);
    expect(keysMinted()).toBe(0);
  });

  it('a member cannot rotate while the org turns off member keys', async () => {
    seed();
    h.orgSettings.mockReturnValue({ permissions: { members_can_create_api_keys: false } });
    const res = await rotate('member');
    expect(res.statusCode).toBe(403);
    expect(keysMinted()).toBe(0);
  });

  it('a member rotates a member-role account they created', async () => {
    seed();
    const res = await rotate('member');
    expect(res.statusCode).toBe(201);
    expect(keysMinted()).toBe(1);
  });

  it('a member cannot rotate an account someone else created', async () => {
    seed({ createdBy: OTHER_CREATOR });
    const res = await rotate('member');
    expect(res.statusCode).toBe(403);
    expect(keysMinted()).toBe(0);
  });

  it('an org admin rotates an admin-role account someone else created', async () => {
    seed({ createdBy: OTHER_CREATOR, scope: 'admin' });
    h.accountRole.mockResolvedValue('admin');
    const res = await rotate('admin');
    expect(res.statusCode).toBe(201);
    expect(keysMinted()).toBe(1);
  });
});
