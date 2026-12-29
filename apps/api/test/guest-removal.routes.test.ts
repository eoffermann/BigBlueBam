import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// DELETE /v1/guests/:id is an org admin action. When the caller has
// authority over the guest's whole account it deactivates the account;
// otherwise (the guest also belongs to an org the caller does not fully
// administer) it removes only this org's access.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});
const authority = vi.hoisted(() => ({ checkGlobalAccountAuthority: vi.fn() }));
vi.mock('../src/services/org.service.js', () => authority);
vi.mock('../src/lib/email-queue.js', () => ({
  sendGuestInvitationEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => true),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => undefined,
  requireScope: () => async () => undefined,
}));

import { resetMockDb, setRows, writes } from './helpers/table-mock-db.js';
import guestRoutes from '../src/routes/guest.routes.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const CALLER = '22222222-2222-4222-8222-222222222222';
const GUEST = '33333333-3333-4333-8333-333333333333';

let callerRole = 'admin';
let app: FastifyInstance;

async function build() {
  app = Fastify();
  app.decorate('requireCan', () => async () => undefined);
  app.addHook('onRequest', async (request) => {
    (request as unknown as Record<string, unknown>).user = {
      id: CALLER,
      org_id: ORG,
      role: callerRole,
      is_superuser: false,
    };
  });
  await app.register(guestRoutes);
  await app.ready();
}

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  callerRole = 'admin';
  setRows('users', [{ user: { id: GUEST, org_id: ORG, email: 'guest@example.test' } }]);
  setRows('projects', [{ id: 'p1' }]);
  if (app) await app.close();
  await build();
});

afterAll(async () => {
  await app?.close();
});

describe('DELETE /v1/guests/:id', () => {
  it('is refused for a plain member and changes nothing', async () => {
    callerRole = 'member';
    await app.close();
    await build();
    const res = await app.inject({ method: 'DELETE', url: `/v1/guests/${GUEST}` });
    expect(res.statusCode).toBe(403);
    expect(authority.checkGlobalAccountAuthority).not.toHaveBeenCalled();
    expect(writes('update', 'users')).toHaveLength(0);
    expect(writes('delete', 'organization_memberships')).toHaveLength(0);
  });

  it('removes only this org access when the caller lacks authority over the whole account', async () => {
    authority.checkGlobalAccountAuthority.mockResolvedValue({
      allowed: false,
      reason: 'not_admin_everywhere',
      message: 'no',
    });
    const res = await app.inject({ method: 'DELETE', url: `/v1/guests/${GUEST}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ success: true, scope: 'org' });
    expect(writes('update', 'users')).toHaveLength(0);
    expect(writes('delete', 'organization_memberships')).toHaveLength(1);
    // The org-scope role row and the project-scope rows for the org's
    // projects, plus the per-account grants inside the org.
    expect(writes('delete', 'account_group_memberships')).toHaveLength(2);
    expect(writes('delete', 'account_permissions')).toHaveLength(1);
  });

  it('deactivates the account when the caller has authority over it', async () => {
    authority.checkGlobalAccountAuthority.mockResolvedValue({ allowed: true, targetRole: 'guest' });
    const res = await app.inject({ method: 'DELETE', url: `/v1/guests/${GUEST}` });
    expect(res.statusCode).toBe(200);
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).toMatchObject({ is_active: false });
  });
});
