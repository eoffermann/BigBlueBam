import { describe, it, expect, vi, beforeEach } from 'vitest';

// An org invitation is addressed to an email address. Only an account whose
// current address is that address, and confirmed, may see or answer it:
//  - an account that registered with an address, then changed to and
//    confirmed a different address, does not keep the invitation;
//  - an account created by an invitation starts unconfirmed (only the
//    onboarding link mailed to the address confirms it), and an admin
//    setting its password does not confirm it either.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, LOG_LEVEL: 'silent' } };
});
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
  hash: vi.fn(async () => '$argon2id$stub'),
}));

import { resetMockDb, setRows, writes, calls } from './helpers/table-mock-db.js';

const FIRST_ORG = '11111111-1111-4111-8111-111111111111';
const SECOND_ORG = '12121212-1212-4212-8212-121212121212';
const INVITER = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const INVITATION = '55555555-5555-4555-8555-555555555555';
const INVITED = 'new.hire@company.example';
const OTHER_MAILBOX = 'someone.else@elsewhere.example';

function invitationRow(extra: Record<string, unknown> = {}) {
  return {
    id: INVITATION,
    org_id: SECOND_ORG,
    user_id: ACCOUNT,
    invited_email: INVITED,
    role: 'admin',
    project_ids: [],
    invited_by: INVITER,
    created_at: new Date(),
    expires_at: new Date(Date.now() + 86_400_000),
    accepted_at: null,
    declined_at: null,
    ...extra,
  };
}

/** The account as stored now, plus an inviter who is a SuperUser. */
function seedState(account: { email: string; email_verified: boolean }, inv = invitationRow()) {
  setRows('org_member_invitations', (call) =>
    call.params.includes(inv.id) && call.params.includes(inv.user_id) ? [inv] : [],
  );
  setRows('organizations', [{ id: SECOND_ORG }]);
  setRows('users', (call) => {
    if (call.params.includes(INVITER)) return [{ id: INVITER, is_superuser: true }];
    if (call.params.includes(ACCOUNT)) return [{ id: ACCOUNT, ...account }];
    return [];
  });
  setRows('organization_memberships', []);
}

beforeEach(() => {
  resetMockDb();
});

describe('invitations record the address they were sent to', () => {
  it('inviteMember stores the lowercased invited address on the pending invitation', async () => {
    setRows('users', [
      {
        id: ACCOUNT,
        org_id: FIRST_ORG,
        email: INVITED,
        display_name: 'Registrant',
        email_verified: false,
        password_hash: '$argon2id$x',
      },
    ]);
    setRows('organization_memberships', []);
    const svc = await import('../src/services/org.service.js');
    await svc.inviteMember(SECOND_ORG, 'New.Hire@Company.example', 'admin', undefined, [], {
      invitedBy: INVITER,
    });
    const ins = writes('insert', 'org_member_invitations');
    expect(ins).toHaveLength(1);
    expect((ins[0]!.values as Record<string, unknown>).invited_email).toBe(INVITED);
  });
});

describe('register, invite, change email, then accept', () => {
  it('an account that moved to and confirmed a different address cannot accept or decline', async () => {
    const svc = await import('../src/services/org.service.js');
    const users = await import('../src/services/superuser-users.service.js');

    // The account confirmed OTHER_MAILBOX through the email-change flow.
    await users.completeEmailVerification(ACCOUNT, OTHER_MAILBOX);
    const swap = writes('update', 'users')[0]!;
    expect(swap.set).toMatchObject({ email: OTHER_MAILBOX, email_verified: true });

    seedState({ email: OTHER_MAILBOX, email_verified: true });
    await expect(
      svc.acceptOrgInvitation({ invitationId: INVITATION, userId: ACCOUNT }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    await expect(
      svc.declineOrgInvitation({ invitationId: INVITATION, userId: ACCOUNT }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
    expect(writes('insert', 'account_group_memberships')).toHaveLength(0);
    expect(writes('update', 'org_member_invitations')).toHaveLength(0);
  });

  it('the list shows only invitations sent to the current address', async () => {
    seedState({ email: OTHER_MAILBOX, email_verified: true });
    const svc = await import('../src/services/org.service.js');
    await svc.listMyOrgInvitations(ACCOUNT);
    const listQuery = calls.filter(
      (c) => c.op === 'select' && c.table === 'org_member_invitations',
    );
    expect(listQuery).toHaveLength(1);
    expect(listQuery[0]!.params).toContain(OTHER_MAILBOX);
    expect(listQuery[0]!.params).not.toContain(INVITED);
  });

  it('allowed: the confirmed owner of the invited address accepts (address compared case-insensitively)', async () => {
    seedState({ email: 'New.Hire@Company.example', email_verified: true });
    const svc = await import('../src/services/org.service.js');
    const res = await svc.acceptOrgInvitation({ invitationId: INVITATION, userId: ACCOUNT });
    expect(res.org_id).toBe(SECOND_ORG);
    expect(writes('insert', 'organization_memberships')).toHaveLength(1);
  });

  it('allowed: the confirmed owner of the invited address declines', async () => {
    seedState({ email: INVITED, email_verified: true });
    const svc = await import('../src/services/org.service.js');
    await svc.declineOrgInvitation({ invitationId: INVITATION, userId: ACCOUNT });
    expect(
      writes('update', 'org_member_invitations').filter((c) => c.set?.declined_at),
    ).toHaveLength(1);
  });
});

describe('accounts created by an invitation', () => {
  it('start unconfirmed', async () => {
    setRows('users', []);
    const svc = await import('../src/services/org.service.js');
    const res = await svc.inviteMember(FIRST_ORG, INVITED, 'member');
    expect(res.kind).toBe('created');
    const ins = writes('insert', 'users');
    expect(ins).toHaveLength(1);
    expect((ins[0]!.values as Record<string, unknown>).email_verified).toBe(false);
  });

  it('an admin password reset does not confirm the address', async () => {
    setRows('users', [{ id: ACCOUNT, email: INVITED, email_verified: false }]);
    const svc = await import('../src/services/org.service.js');
    await svc.resetMemberPassword({
      orgId: FIRST_ORG,
      targetUserId: ACCOUNT,
      callerUserId: INVITER,
      callerIsSuperuser: true,
      callerRole: 'owner',
      newPassword: 'chosen-password-123',
    });
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).not.toHaveProperty('email_verified');
  });

  it('a second org invitation to that address cannot be accepted until the address is confirmed', async () => {
    seedState({ email: INVITED, email_verified: false });
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.acceptOrgInvitation({ invitationId: INVITATION, userId: ACCOUNT }),
    ).rejects.toBeInstanceOf(svc.InviteeEmailNotVerifiedError);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });
});
