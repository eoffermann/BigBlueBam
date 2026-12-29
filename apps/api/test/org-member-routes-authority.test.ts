import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Route-level checks for org member actions on a member's global account,
// using the real org.service rules over a table-aware db mock:
//  - PATCH /org/members/:id/email and POST /org/members/:id/send-password-reset
//    need authority over the whole account;
//  - POST /org/members/invite and /invite/bulk answer an existing account
//    with a pending invitation (202 / pending: true) and write no membership.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => undefined,
  requireScope: () => async () => undefined,
  requireWebSession: async () => undefined,
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => undefined }));
const mail = vi.hoisted(() => ({
  sendMemberInvitationEmail: vi.fn(async () => true),
  sendPasswordResetEmail: vi.fn(async () => true),
  sendEmailVerificationEmail: vi.fn(async () => true),
  sendEmailChangeNoticeEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => true),
}));
vi.mock('../src/lib/email-queue.js', () => mail);
const reset = vi.hoisted(() => ({
  mintToken: vi.fn(async () => ({ token: 'tok', expiresAt: new Date(Date.now() + 3_600_000) })),
}));
vi.mock('../src/services/password-reset.service.js', () => reset);
const su = vi.hoisted(() => ({
  initiateEmailChange: vi.fn(async () => undefined),
  findUserByEmail: vi.fn(async () => null),
}));
vi.mock('../src/services/superuser-users.service.js', () => su);
vi.mock('../src/services/org.service.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/org.service.js')>()),
  getOrganizationCached: vi.fn(async () => ({ id: 'org', name: 'Org', settings: {} })),
}));

import { resetMockDb, setRows, writes, type Call } from './helpers/table-mock-db.js';
import orgRoutes from '../src/routes/org.routes.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CALLER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LOCAL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // member of A only
const SHARED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'; // member of A, owner of B
const OUTSIDER = 'ffffffff-ffff-4fff-8fff-ffffffffffff'; // member of B only
const KNOWN_ORGS = [ORG_A, ORG_B];

const people = [
  { id: CALLER, email: 'caller@example.test', display_name: 'Caller', is_superuser: false },
  { id: LOCAL, email: 'local@example.test', display_name: 'Local', is_superuser: false },
  { id: SHARED, email: 'shared@example.test', display_name: 'Shared', is_superuser: false },
  { id: OUTSIDER, email: 'outsider@example.test', display_name: 'Outsider', is_superuser: false },
];
const memberships = [
  { user_id: CALLER, org_id: ORG_A },
  { user_id: LOCAL, org_id: ORG_A },
  { user_id: SHARED, org_id: ORG_A },
  { user_id: SHARED, org_id: ORG_B },
  { user_id: OUTSIDER, org_id: ORG_B },
];
const roles = [
  { user_id: CALLER, org_id: ORG_A, role: 'owner' },
  { user_id: LOCAL, org_id: ORG_A, role: 'member' },
  { user_id: SHARED, org_id: ORG_A, role: 'member' },
  { user_id: SHARED, org_id: ORG_B, role: 'owner' },
  { user_id: OUTSIDER, org_id: ORG_B, role: 'member' },
];

function seed() {
  const strs = (call: Call) => call.params.filter((p): p is string => typeof p === 'string');
  const filt = <T extends { user_id: string; org_id: string }>(rows: T[], call: Call) => {
    const ids = strs(call);
    const orgs = ids.filter((p) => KNOWN_ORGS.includes(p));
    return rows.filter(
      (r) => ids.includes(r.user_id) && (orgs.length === 0 || orgs.includes(r.org_id)),
    );
  };
  setRows('users', (call) =>
    people.filter((u) => strs(call).includes(u.id) || strs(call).includes(u.email)),
  );
  setRows('organization_memberships', (call) =>
    filt(memberships, call).map((m) => ({ id: `m-${m.user_id}-${m.org_id}`, version: 1, ...m })),
  );
  setRows('account_group_memberships', (call) =>
    filt(roles, call).map((r) => ({
      user_id: r.user_id,
      scope_id: r.org_id,
      legacy_role: r.role,
      org_id: r.role === 'owner' || r.role === 'admin' ? r.org_id : undefined,
    })),
  );
}

let app: FastifyInstance;
async function build() {
  app = Fastify();
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', null);
  app.addHook('onRequest', async (request) => {
    (request as unknown as Record<string, unknown>).user = {
      id: CALLER,
      org_id: ORG_A,
      role: 'owner',
      is_superuser: false,
      email: 'caller@example.test',
      display_name: 'Caller',
    };
  });
  await app.register(orgRoutes);
  await app.ready();
}

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  seed();
  if (app) await app.close();
  await build();
});

afterAll(async () => {
  await app?.close();
});

describe('PATCH /org/members/:id/email', () => {
  it('refuses a member who also owns another org', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/org/members/${SHARED}/email`,
      payload: { new_email: 'new@example.test' },
    });
    expect(res.statusCode).toBe(403);
    expect(su.initiateEmailChange).not.toHaveBeenCalled();
  });

  it('stages the change for a member of only the caller org', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/org/members/${LOCAL}/email`,
      payload: { new_email: 'new@example.test' },
    });
    expect(res.statusCode).toBe(200);
    expect(su.initiateEmailChange).toHaveBeenCalledWith(LOCAL, 'new@example.test', expect.any(String));
  });
});

describe('POST /org/members/:id/send-password-reset', () => {
  it('refuses a member who also owns another org', async () => {
    const res = await app.inject({ method: 'POST', url: `/org/members/${SHARED}/send-password-reset` });
    expect(res.statusCode).toBe(403);
    expect(reset.mintToken).not.toHaveBeenCalled();
  });

  it('answers 404 for someone outside the caller org', async () => {
    const res = await app.inject({ method: 'POST', url: `/org/members/${OUTSIDER}/send-password-reset` });
    expect(res.statusCode).toBe(404);
    expect(reset.mintToken).not.toHaveBeenCalled();
  });

  it('mints a reset link for a member of only the caller org', async () => {
    const res = await app.inject({ method: 'POST', url: `/org/members/${LOCAL}/send-password-reset` });
    expect(res.statusCode).toBe(200);
    expect(reset.mintToken).toHaveBeenCalledTimes(1);
  });
});

describe('POST /org/members/invite', () => {
  it('answers 202 with a pending invitation for an existing account and writes no membership', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'outsider@example.test', role: 'member' },
    });
    expect(res.statusCode).toBe(202);
    const data = res.json().data;
    expect(data).toMatchObject({ pending: true, was_existing: true, email: 'outsider@example.test' });
    expect(data.invitation_id).toBeTruthy();
    expect(data).not.toHaveProperty('id');
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
    expect(writes('insert', 'org_member_invitations')).toHaveLength(1);
  });

  it('answers 201 and creates the account for a new email', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/org/members/invite',
      payload: { email: 'brand.new@example.test', role: 'member' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ pending: false, was_existing: false });
    expect(writes('insert', 'organization_memberships')).toHaveLength(1);
  });
});

describe('POST /org/members/invite/bulk', () => {
  it('reports existing accounts as pending and writes no membership for them', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/org/members/invite/bulk',
      payload: { invites: [{ email: 'outsider@example.test', role: 'member' }] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.total_succeeded).toBe(1);
    expect(body.succeeded[0]).toMatchObject({ pending: true, email: 'outsider@example.test' });
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });
});
