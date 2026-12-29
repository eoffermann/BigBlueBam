import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Guest administration (/v1/guests/*) is for org admins, owners and
// SuperUsers only. requireScope('admin') limits API keys and requireCan may
// not deny, so the routes carry requireOrgAdmin. A guest may only be given
// projects of the org that invited them: at invite time, at acceptance and
// when an admin changes the guest's scope.

vi.mock('../../src/db/index.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../../src/env.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { env: { ...m.testEnv, FRONTEND_URL: 'http://localhost' } };
});
vi.mock('../../src/services/org.service.js', () => ({ checkGlobalAccountAuthority: vi.fn() }));
vi.mock('../../src/services/role-resolver.js', () => ({
  setUserOrgRole: vi.fn(async () => undefined),
  clearUserOrgRole: vi.fn(async () => undefined),
}));
vi.mock('../../src/lib/email-queue.js', () => ({
  sendGuestInvitationEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => false),
}));
vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => '$argon2id$stub') }, hash: vi.fn(async () => '$argon2id$stub') }));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  // Like the real requireScope: a signed-in session (no API key) passes.
  requireScope: () => async () => undefined,
}));

import { calls, resetMockDb, setRows, setUpdateImpl, writes } from '../helpers/table-mock-db.js';
import guestRoutes from '../../src/routes/guest.routes.js';

const ORG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const OTHER_ORG = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const GUEST = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const ADMIN = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const MEMBER = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
const ORG_PROJECT = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const OTHER_ORG_PROJECT = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';

let currentUser: Record<string, unknown> | null = null;
let app: FastifyInstance;

function as(id: string, role: string) {
  currentUser = { id, org_id: ORG, active_org_id: ORG, role, is_superuser: false, api_key_scope: null };
}

/** Project rows answer by the ids in the WHERE clause, like the real table. */
function projectRows() {
  const all = [
    { id: ORG_PROJECT, org_id: ORG },
    { id: OTHER_ORG_PROJECT, org_id: OTHER_ORG },
  ];
  setRows('projects', (call) => {
    const wanted = call.params.filter((p): p is string => typeof p === 'string');
    return all.filter((p) => wanted.includes(p.id) || wanted.includes(p.org_id));
  });
}

function insertedProjectIds(): string[] {
  return writes('insert', 'project_memberships').flatMap((c) =>
    ([] as Array<{ project_id: string }>).concat(c.values as never).map((v) => v.project_id),
  );
}

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  projectRows();
  // The target of /v1/guests/:id is a guest of ORG.
  setRows('users', [
    { user: { id: GUEST, email: 'guest@example.test', org_id: ORG }, legacy_role: 'guest' },
  ]);
  if (app) await app.close();
  app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    (request as unknown as { user: unknown }).user = currentUser;
  });
  await app.register(guestRoutes);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

describe('guest admin routes need an org admin or owner', () => {
  it('a guest cannot change their own project scope', async () => {
    as(GUEST, 'guest');
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/guests/${GUEST}/scope`,
      payload: { project_ids: [ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(403);
    expect(writes('insert', 'project_memberships')).toHaveLength(0);
    expect(writes('delete', 'project_memberships')).toHaveLength(0);
  });

  it('a member cannot invite a guest', async () => {
    as(MEMBER, 'member');
    setRows('users', []);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/guests/invite',
      payload: { email: 'new-guest@example.test', project_ids: [ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(403);
    expect(writes('insert', 'guest_invitations')).toHaveLength(0);
  });

  it.each([
    ['GET', '/v1/guests'],
    ['GET', '/v1/guests/invitations'],
    ['DELETE', '/v1/guests/invitations/2a2a2a2a-2a2a-4a2a-8a2a-2a2a2a2a2a2a'],
    ['POST', '/v1/guests/invitations/2a2a2a2a-2a2a-4a2a-8a2a-2a2a2a2a2a2a/resend'],
    ['DELETE', `/v1/guests/${GUEST}`],
  ])('a viewer gets 403 from %s %s', async (method, url) => {
    as(MEMBER, 'viewer');
    const res = await app.inject({ method: method as 'GET', url });
    expect(res.statusCode).toBe(403);
    expect(calls.filter((c) => c.op !== 'select')).toHaveLength(0);
  });

  it('an admin can list guests', async () => {
    as(ADMIN, 'admin');
    setRows('users', [{ id: GUEST, email: 'guest@example.test', role: 'guest' }]);
    const res = await app.inject({ method: 'GET', url: '/v1/guests' });
    expect(res.statusCode).toBe(200);
  });
});

describe('guests only ever get projects of the inviting org', () => {
  it('an owner cannot put another org project in a guest scope', async () => {
    as(ADMIN, 'owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/guests/${GUEST}/scope`,
      payload: { project_ids: [OTHER_ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(400);
    expect(insertedProjectIds()).not.toContain(OTHER_ORG_PROJECT);
    expect(writes('delete', 'project_memberships')).toHaveLength(0);
  });

  it('an admin sets a guest scope to projects of the org', async () => {
    as(ADMIN, 'admin');
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/guests/${GUEST}/scope`,
      payload: { project_ids: [ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(200);
    expect(insertedProjectIds()).toEqual([ORG_PROJECT]);
    // Only this org's memberships are replaced: the delete is limited to
    // the org's project ids.
    const del = writes('delete', 'project_memberships');
    expect(del).toHaveLength(1);
    expect(del[0]!.params).toContain(ORG_PROJECT);
  });

  it('an admin cannot change their own scope through the guest route', async () => {
    as(ADMIN, 'admin');
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/guests/${ADMIN}/scope`,
      payload: { project_ids: [ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(403);
    expect(writes('insert', 'project_memberships')).toHaveLength(0);
  });

  it('an invite listing another org project is refused', async () => {
    as(ADMIN, 'admin');
    setRows('users', []);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/guests/invite',
      payload: { email: 'new-guest@example.test', project_ids: [ORG_PROJECT, OTHER_ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(400);
    expect(writes('insert', 'guest_invitations')).toHaveLength(0);
  });

  it('an admin invites a guest to a project of the org', async () => {
    as(ADMIN, 'admin');
    setRows('users', []);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/guests/invite',
      payload: { email: 'new-guest@example.test', project_ids: [ORG_PROJECT] },
    });
    expect(res.statusCode).toBe(201);
    const inv = writes('insert', 'guest_invitations');
    expect(inv).toHaveLength(1);
    expect((inv[0]!.values as { project_ids: string[] }).project_ids).toEqual([ORG_PROJECT]);
  });

  it('accepting an invitation joins only projects of the inviting org', async () => {
    currentUser = null;
    const invitation = {
      id: 'inv-1',
      org_id: ORG,
      email: 'new-guest@example.test',
      token: 'tok',
      project_ids: [ORG_PROJECT, OTHER_ORG_PROJECT],
      channel_ids: null,
      accepted_at: null,
      expires_at: new Date(Date.now() + 86_400_000),
    };
    setRows('guest_invitations', [invitation]);
    setUpdateImpl('guest_invitations', () => [invitation]);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/guests/accept/tok',
      payload: { email: 'new-guest@example.test', display_name: 'New Guest', password: 'long-enough-pw' },
    });
    expect(res.statusCode).toBe(201);
    expect(insertedProjectIds()).toEqual([ORG_PROJECT]);
  });
});
