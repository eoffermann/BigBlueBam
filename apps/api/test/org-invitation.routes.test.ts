import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The invitee answers an org invitation personally: a signed-in session (or
// device session) of the invited account. API keys and SuperUser
// impersonation cannot accept on the invitee's behalf, and the service is
// always called with the signed-in user's own id.

const INVITEE = '33333333-3333-4333-8333-333333333333';
const INVITATION = '55555555-5555-4555-8555-555555555555';
const ORG = '11111111-1111-4111-8111-111111111111';

const m = vi.hoisted(() => {
  class OrgInvitationNotFoundError extends Error {}
  class InviteeEmailNotVerifiedError extends Error {}
  return {
    OrgInvitationNotFoundError,
    InviteeEmailNotVerifiedError,
    accountEmailVerified: vi.fn(),
    acceptOrgInvitation: vi.fn(),
    declineOrgInvitation: vi.fn(),
    listMyOrgInvitations: vi.fn(),
    listPendingOrgInvitations: vi.fn(),
    revokeOrgInvitation: vi.fn(),
  };
});

vi.mock('../src/services/org.service.js', () => m);
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => undefined }));

import orgInvitationRoutes from '../src/routes/org-invitation.routes.js';

type Auth = { method: 'session' | 'api_key' | 'device'; impersonating?: boolean; role?: string };
let auth: Auth | null = { method: 'session' };

let app: FastifyInstance;
async function build() {
  app = Fastify();
  app.addHook('onRequest', async (request) => {
    const r = request as unknown as Record<string, unknown>;
    if (!auth) {
      r.user = null;
      return;
    }
    r.user = {
      id: INVITEE,
      org_id: '77777777-7777-4777-8777-777777777777',
      role: auth.role ?? 'member',
      is_superuser: false,
    };
    r.authMethod = auth.method;
    r.isImpersonating = auth.impersonating === true;
  });
  await app.register(orgInvitationRoutes);
  await app.ready();
}

beforeEach(async () => {
  vi.clearAllMocks();
  auth = { method: 'session' };
  m.acceptOrgInvitation.mockResolvedValue({ org_id: ORG, role: 'member', projects_added: [] });
  m.declineOrgInvitation.mockResolvedValue({ id: INVITATION });
  m.listMyOrgInvitations.mockResolvedValue([]);
  m.accountEmailVerified.mockResolvedValue(true);
  if (app) await app.close();
  await build();
});

afterAll(async () => {
  await app?.close();
});

describe('POST /me/org-invitations/:id/accept', () => {
  it('accepts for the signed-in invitee', async () => {
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(200);
    expect(m.acceptOrgInvitation).toHaveBeenCalledWith({ invitationId: INVITATION, userId: INVITEE });
    expect(res.json().data).toMatchObject({ org_id: ORG });
  });

  it('accepts from a device session too', async () => {
    auth = { method: 'device' };
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(200);
  });

  it('refuses an API key', async () => {
    auth = { method: 'api_key' };
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('INVITEE_SIGN_IN_REQUIRED');
    expect(m.acceptOrgInvitation).not.toHaveBeenCalled();
  });

  it('refuses while impersonating', async () => {
    auth = { method: 'session', impersonating: true };
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(403);
    expect(m.acceptOrgInvitation).not.toHaveBeenCalled();
  });

  it('answers 404 when the invitation is not open for this account', async () => {
    m.acceptOrgInvitation.mockRejectedValue(new m.OrgInvitationNotFoundError());
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(404);
  });

  it('requires sign-in', async () => {
    auth = null;
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(401);
    expect(m.acceptOrgInvitation).not.toHaveBeenCalled();
  });

  it('answers 403 EMAIL_NOT_VERIFIED when the account has not confirmed its email', async () => {
    m.acceptOrgInvitation.mockRejectedValue(new m.InviteeEmailNotVerifiedError('Confirm your email'));
    const res = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/accept` });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('GET /me/org-invitations', () => {
  it('lists invitations for a confirmed account', async () => {
    m.listMyOrgInvitations.mockResolvedValue([{ id: INVITATION, org_id: ORG }]);
    const res = await app.inject({ method: 'GET', url: '/me/org-invitations' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: [{ id: INVITATION }], email_verification_required: false });
  });

  it('shows none to an account whose email is not confirmed', async () => {
    m.accountEmailVerified.mockResolvedValue(false);
    m.listMyOrgInvitations.mockResolvedValue([{ id: INVITATION, org_id: ORG }]);
    const res = await app.inject({ method: 'GET', url: '/me/org-invitations' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], email_verification_required: true });
    expect(m.listMyOrgInvitations).not.toHaveBeenCalled();
  });
});

describe('POST /me/org-invitations/:id/decline', () => {
  it('declines for the signed-in invitee and refuses an API key', async () => {
    const ok = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/decline` });
    expect(ok.statusCode).toBe(200);
    expect(m.declineOrgInvitation).toHaveBeenCalledWith({ invitationId: INVITATION, userId: INVITEE });

    auth = { method: 'api_key' };
    vi.clearAllMocks();
    const no = await app.inject({ method: 'POST', url: `/me/org-invitations/${INVITATION}/decline` });
    expect(no.statusCode).toBe(403);
    expect(m.declineOrgInvitation).not.toHaveBeenCalled();
  });
});

describe('org admin invitation list', () => {
  it('is refused for a plain member and allowed for an admin', async () => {
    const member = await app.inject({ method: 'GET', url: '/org/invitations' });
    expect(member.statusCode).toBe(403);

    auth = { method: 'session', role: 'admin' };
    m.listPendingOrgInvitations.mockResolvedValue([]);
    const admin = await app.inject({ method: 'GET', url: '/org/invitations' });
    expect(admin.statusCode).toBe(200);
    expect(m.listPendingOrgInvitations).toHaveBeenCalledWith('77777777-7777-4777-8777-777777777777');
  });
});

describe('DELETE /org/invitations/:id', () => {
  it('is refused for a plain member', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/org/invitations/${INVITATION}` });
    expect(res.statusCode).toBe(403);
    expect(m.revokeOrgInvitation).not.toHaveBeenCalled();
  });

  it("withdraws an invitation from the admin's own org", async () => {
    auth = { method: 'session', role: 'admin' };
    m.revokeOrgInvitation.mockResolvedValue(true);
    const res = await app.inject({ method: 'DELETE', url: `/org/invitations/${INVITATION}` });
    expect(res.statusCode).toBe(200);
    expect(m.revokeOrgInvitation).toHaveBeenCalledWith(
      '77777777-7777-4777-8777-777777777777',
      INVITATION,
    );
  });

  it('answers 404 when no open invitation matches in this org', async () => {
    auth = { method: 'session', role: 'owner' };
    m.revokeOrgInvitation.mockResolvedValue(false);
    const res = await app.inject({ method: 'DELETE', url: `/org/invitations/${INVITATION}` });
    expect(res.statusCode).toBe(404);
  });
});
