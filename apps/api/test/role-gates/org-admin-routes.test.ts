import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Org administration routes act only for org admins, owners and SuperUsers.
// requireScope('admin') only limits API keys (a signed-in session always
// passes) and requireCan may not deny, so each route carries requireOrgAdmin.
// Inviting is open to members only when the org enables
// members_can_invite_members, never to viewers or guests, and the invited
// role may not be above the inviter's own role.

const ORG = '77777777-7777-4777-8777-777777777777';
const TARGET = '99999999-9999-4999-8999-999999999999';

const h = vi.hoisted(() => ({
  updateOrganization: vi.fn(async (_orgId: string, data: Record<string, unknown>) => ({
    id: '77777777-7777-4777-8777-777777777777',
    name: 'Org',
    settings: data.settings ?? {},
  })),
  inviteMember: vi.fn(async (_org: string, email: string, role: string) => ({
    kind: 'created',
    user: {
      id: 'new-user',
      email,
      display_name: 'New',
      avatar_url: null,
      role,
      is_active: true,
      created_at: new Date(0),
      needs_onboarding: false,
    },
    projects_added: [],
    projects_skipped: [],
  })),
  getOrgMemberDetail: vi.fn(async () => ({ id: '99999999-9999-4999-8999-999999999999', role: 'member' })),
  getMemberProjectsInOrg: vi.fn(async () => []),
  orgSettings: { current: { permissions: { members_can_invite_members: true } } as Record<string, unknown> },
}));

vi.mock('../../src/env.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { env: { ...m.testEnv, FRONTEND_URL: 'http://localhost' } };
});
vi.mock('../../src/db/index.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../../src/services/org.service.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return {
    ...orig,
    updateOrganization: h.updateOrganization,
    inviteMember: h.inviteMember,
    getOrgMemberDetail: h.getOrgMemberDetail,
    getMemberProjectsInOrg: h.getMemberProjectsInOrg,
    invalidateOrgCache: vi.fn(),
    getOrganizationCached: vi.fn(async () => ({ id: ORG, name: 'Org', settings: h.orgSettings.current })),
  };
});
vi.mock('../../src/services/password-reset.service.js', () => ({ mintToken: vi.fn() }));
vi.mock('../../src/services/role-resolver.js', () => ({
  resolveOrgUserRoles: vi.fn(),
  resolveUserOrgRole: vi.fn(),
  setUserOrgRole: vi.fn(),
}));
vi.mock('../../src/lib/email-queue.js', () => ({
  sendMemberInvitationEmail: vi.fn(async () => false),
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendEmailVerificationEmail: vi.fn(async () => undefined),
  sendEmailChangeNoticeEmail: vi.fn(async () => undefined),
  isSmtpConfigured: vi.fn(async () => false),
}));
vi.mock('../../src/services/superuser-users.service.js', () => ({
  initiateEmailChange: vi.fn(),
  findUserByEmail: vi.fn(),
}));
vi.mock('../../src/services/user-deletion.service.js', () => ({
  checkAdminDeletionEligibility: vi.fn(),
  softDeleteUser: vi.fn(),
  CannotDeleteSelfError: class extends Error {},
  CannotDeleteSuperuserError: class extends Error {},
  UserNotFoundError: class extends Error {},
}));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireWebSession: async () => undefined,
  // Same behavior as the real requireScope: SuperUsers and signed-in
  // sessions (api_key_scope === null) pass.
  requireScope: (_min: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    const u = request.user as unknown as { is_superuser: boolean; api_key_scope: string | null } | null;
    if (!u) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
    if (u.is_superuser || u.api_key_scope === null) return;
    return reply.status(403).send({ error: { code: 'FORBIDDEN' } });
  },
}));

import { calls, resetMockDb } from '../helpers/table-mock-db.js';
import orgRoutes from '../../src/routes/org.routes.js';
import launchpadRoutes from '../../src/routes/launchpad.routes.js';
import priorityRoutes from '../../src/routes/priority.routes.js';

const apps: Record<string, FastifyInstance> = {};

async function buildApp(role: string): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {} as never);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = {
      id: '88888888-8888-4888-8888-888888888888',
      email: 'caller@org.example',
      display_name: 'Caller',
      org_id: ORG,
      active_org_id: ORG,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  await app.register(orgRoutes);
  await app.register(launchpadRoutes);
  await app.register(priorityRoutes);
  await app.ready();
  return app;
}

beforeAll(async () => {
  for (const role of ['guest', 'viewer', 'member', 'admin', 'owner']) {
    apps[role] = await buildApp(role);
  }
});
afterAll(async () => {
  for (const app of Object.values(apps)) await app.close();
});
beforeEach(() => {
  resetMockDb();
  h.updateOrganization.mockClear();
  h.inviteMember.mockClear();
  h.getOrgMemberDetail.mockClear();
  h.getMemberProjectsInOrg.mockClear();
  h.orgSettings.current = { permissions: { members_can_invite_members: true } };
});

const MEMBER_ROUTES: Array<[string, string, Record<string, unknown>?]> = [
  ['GET', `/org/members/${TARGET}`],
  ['PATCH', `/org/members/${TARGET}/profile`, { display_name: 'x' }],
  ['PATCH', `/org/members/${TARGET}/email`, { new_email: 'x@example.test' }],
  ['PATCH', `/org/members/${TARGET}/active`, { is_active: false }],
  ['POST', `/org/members/${TARGET}/transfer-ownership`],
  ['GET', `/org/members/${TARGET}/projects`],
  ['POST', `/org/members/${TARGET}/projects`, { assignments: [{ project_id: TARGET, role: 'member' }] }],
  ['PATCH', `/org/members/${TARGET}/projects/${TARGET}`, { role: 'member' }],
  ['DELETE', `/org/members/${TARGET}/projects/${TARGET}`],
  ['POST', `/org/members/${TARGET}/force-password-change`],
  ['POST', `/org/members/${TARGET}/reset-ftue`],
  ['POST', `/org/members/${TARGET}/sign-out-everywhere`],
  ['GET', `/org/members/${TARGET}/api-keys`],
  ['POST', `/org/members/${TARGET}/api-keys`, { name: 'k', scope: 'read' }],
  ['DELETE', `/org/members/${TARGET}/api-keys/${TARGET}`],
  ['GET', `/org/members/${TARGET}/activity`],
  ['POST', `/org/members/${TARGET}/reset-password`, {}],
  ['POST', `/org/members/${TARGET}/send-password-reset`],
  ['PATCH', `/org/members/${TARGET}`, { role: 'viewer' }],
  ['GET', `/org/members/${TARGET}/deletion-eligibility`],
  ['POST', `/org/members/${TARGET}/delete-account`, {}],
  ['DELETE', `/org/members/${TARGET}`],
  ['PATCH', '/org', { name: 'Renamed' }],
  ['GET', '/org/smtp-settings'],
  ['PUT', '/org/smtp-settings', { smtp_host: 'relay.example.test' }],
  ['GET', '/org/launchpad-apps'],
  ['PUT', '/org/launchpad-apps', { apps: null }],
  ['POST', '/priorities', { name: 'Urgent', color: '#ff0000' }],
  ['PATCH', `/priorities/${TARGET}`, { name: 'Renamed' }],
  ['DELETE', `/priorities/${TARGET}`],
  ['POST', '/priorities/reorder', { ids: [TARGET] }],
];

describe('org admin routes refuse members, viewers and guests', () => {
  for (const role of ['guest', 'viewer', 'member']) {
    it.each(MEMBER_ROUTES)(`${role}: %s %s answers 403 and writes nothing`, async (method, url, payload) => {
      const res = await apps[role]!.inject({ method: method as 'GET', url, payload });
      expect(res.statusCode).toBe(403);
      expect(calls.filter((c) => c.op !== 'select')).toHaveLength(0);
      expect(h.updateOrganization).not.toHaveBeenCalled();
    });
  }

  it('an admin reads a member detail and their projects', async () => {
    const detail = await apps.admin!.inject({ method: 'GET', url: `/org/members/${TARGET}` });
    expect(detail.statusCode).toBe(200);
    expect(h.getOrgMemberDetail).toHaveBeenCalledWith(ORG, TARGET);
    const projects = await apps.admin!.inject({ method: 'GET', url: `/org/members/${TARGET}/projects` });
    expect(projects.statusCode).toBe(200);
    expect(h.getMemberProjectsInOrg).toHaveBeenCalledWith(ORG, TARGET);
  });

  it('an admin reads the org launchpad settings', async () => {
    const res = await apps.admin!.inject({ method: 'GET', url: '/org/launchpad-apps' });
    expect(res.statusCode).toBe(200);
  });

  it('an owner updates the org', async () => {
    const res = await apps.owner!.inject({ method: 'PATCH', url: '/org', payload: { name: 'Renamed' } });
    expect(res.statusCode).toBe(200);
    expect(h.updateOrganization).toHaveBeenCalled();
  });
});

describe('inviting org members', () => {
  it('a member allowed to invite cannot invite someone as admin', async () => {
    const res = await apps.member!.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'new@example.test', role: 'admin' },
    });
    expect(res.statusCode).toBe(403);
    expect(h.inviteMember).not.toHaveBeenCalled();
  });

  it('a member allowed to invite invites a member', async () => {
    const res = await apps.member!.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'new@example.test', role: 'member' },
    });
    expect(res.statusCode).toBe(201);
    expect(h.inviteMember).toHaveBeenCalledTimes(1);
  });

  it('a member cannot invite when the org has not enabled it', async () => {
    h.orgSettings.current = {};
    const res = await apps.member!.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'new@example.test', role: 'member' },
    });
    expect(res.statusCode).toBe(403);
    expect(h.inviteMember).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'guest'])('a %s cannot invite even when members may', async (role) => {
    const single = await apps[role]!.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'new@example.test', role: 'member' },
    });
    expect(single.statusCode).toBe(403);
    const bulk = await apps[role]!.inject({
      method: 'POST',
      url: '/org/members/invite/bulk',
      payload: { invites: [{ email: 'new@example.test', role: 'member' }] },
    });
    expect(bulk.statusCode).toBe(403);
    expect(h.inviteMember).not.toHaveBeenCalled();
  });

  it('bulk invite refuses rows with a role above the inviter and keeps the rest', async () => {
    const res = await apps.member!.inject({
      method: 'POST',
      url: '/org/members/invite/bulk',
      payload: {
        invites: [
          { email: 'a@example.test', role: 'admin' },
          { email: 'b@example.test', role: 'member' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { failed: Array<{ email: string; code: string }>; total_succeeded: number } };
    expect(body.data.failed).toEqual([
      expect.objectContaining({ email: 'a@example.test', code: 'ROLE_NOT_ALLOWED' }),
    ]);
    expect(body.data.total_succeeded).toBe(1);
    expect(h.inviteMember).toHaveBeenCalledTimes(1);
  });

  it('an admin invites an admin', async () => {
    const res = await apps.admin!.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'new@example.test', role: 'admin' },
    });
    expect(res.statusCode).toBe(201);
    expect(h.inviteMember).toHaveBeenCalledTimes(1);
  });
});
