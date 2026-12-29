import { describe, it, expect, vi, beforeEach } from 'vitest';

// Inviting an email that already has an account must not attach that
// account to the org. It records a pending invitation that the invitee
// accepts (or declines) while signed in as themselves; only acceptance
// creates the membership. Inviting an email with no account yet keeps the
// existing flow: the account and its first membership are created at once.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { resetMockDb, setRows, writes } from './helpers/table-mock-db.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const INVITER = '22222222-2222-4222-8222-222222222222';
const INVITEE = '33333333-3333-4333-8333-333333333333';
const SOMEONE_ELSE = '44444444-4444-4444-8444-444444444444';
const INVITATION = '55555555-5555-4555-8555-555555555555';
const PROJECT = '66666666-6666-4666-8666-666666666666';

const existingAccount = {
  id: INVITEE,
  org_id: '77777777-7777-4777-8777-777777777777',
  email: 'person@example.test',
  display_name: 'Person',
  avatar_url: null,
  password_hash: '$argon2id$existing',
  is_active: true,
  is_superuser: false,
  created_at: new Date(),
};

function pendingInvitation(extra: Record<string, unknown> = {}) {
  return {
    id: INVITATION,
    org_id: ORG,
    user_id: INVITEE,
    role: 'admin',
    project_ids: [PROJECT],
    invited_by: INVITER,
    created_at: new Date(),
    expires_at: new Date(Date.now() + 86_400_000),
    accepted_at: null,
    declined_at: null,
    ...extra,
  };
}

/** Answer invitation lookups only when the WHERE names both the id and the user. */
function seedInvitation(row: Record<string, unknown>) {
  setRows('org_member_invitations', (call) =>
    call.params.includes(row.id) && call.params.includes(row.user_id) ? [row] : [],
  );
}

beforeEach(() => {
  resetMockDb();
});

describe('inviteMember', () => {
  it('records a pending invitation for an existing account and writes no membership', async () => {
    setRows('users', [existingAccount]);
    setRows('organization_memberships', []);
    setRows('projects', [{ id: PROJECT, org_id: ORG }]);
    const svc = await import('../src/services/org.service.js');

    const res = await svc.inviteMember(ORG, 'Person@Example.test', 'admin', undefined, [PROJECT], {
      invitedBy: INVITER,
    });

    expect(res.kind).toBe('pending');
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
    expect(writes('insert', 'account_group_memberships')).toHaveLength(0);
    expect(writes('insert', 'project_memberships')).toHaveLength(0);
    const inv = writes('insert', 'org_member_invitations');
    expect(inv).toHaveLength(1);
    expect(inv[0]!.values).toMatchObject({
      org_id: ORG,
      user_id: INVITEE,
      role: 'admin',
      project_ids: [PROJECT],
      invited_by: INVITER,
    });
    // Nothing about the existing account's credentials leaves the service.
    expect(JSON.stringify(res)).not.toContain('$argon2id$');
  });

  it('still reports ALREADY_MEMBER when the account is already in the org', async () => {
    setRows('users', [existingAccount]);
    setRows('organization_memberships', [{ id: 'm1' }]);
    const svc = await import('../src/services/org.service.js');
    await expect(svc.inviteMember(ORG, 'person@example.test', 'member')).rejects.toBeInstanceOf(
      svc.AlreadyMemberError,
    );
    expect(writes('insert', 'org_member_invitations')).toHaveLength(0);
  });

  it('creates the account and its membership right away for an email with no account', async () => {
    setRows('users', []);
    const svc = await import('../src/services/org.service.js');
    const res = await svc.inviteMember(ORG, 'new.person@example.test', 'member');

    expect(res.kind).toBe('created');
    expect(writes('insert', 'users')).toHaveLength(1);
    expect(writes('insert', 'organization_memberships')).toHaveLength(1);
    expect(writes('insert', 'account_group_memberships')).toHaveLength(1);
    expect(writes('insert', 'org_member_invitations')).toHaveLength(0);
    if (res.kind === 'created') {
      expect(res.user.email).toBe('new.person@example.test');
      expect(res.user.needs_onboarding).toBe(true);
      expect(res.user).not.toHaveProperty('password_hash');
    }
  });
});

describe('acceptOrgInvitation', () => {
  it('adds the invitee to the org with the invited role and projects', async () => {
    seedInvitation(pendingInvitation());
    setRows('organization_memberships', []);
    setRows('projects', [{ id: PROJECT, org_id: ORG }]);
    setRows('project_memberships', []);
    const svc = await import('../src/services/org.service.js');

    const res = await svc.acceptOrgInvitation({ invitationId: INVITATION, userId: INVITEE });

    expect(res).toMatchObject({ org_id: ORG, role: 'admin' });
    const m = writes('insert', 'organization_memberships');
    expect(m).toHaveLength(1);
    expect(m[0]!.values).toMatchObject({ user_id: INVITEE, org_id: ORG, is_default: false });
    expect(writes('insert', 'account_group_memberships')).toHaveLength(1);
    expect(writes('insert', 'project_memberships')).toHaveLength(1);
    expect(
      writes('update', 'org_member_invitations').filter((c) => c.set?.accepted_at),
    ).toHaveLength(1);
  });

  it('refuses an invitation addressed to a different account', async () => {
    seedInvitation(pendingInvitation());
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.acceptOrgInvitation({ invitationId: INVITATION, userId: SOMEONE_ELSE }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });

  it('refuses an expired invitation', async () => {
    seedInvitation(pendingInvitation({ expires_at: new Date(Date.now() - 1000) }));
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.acceptOrgInvitation({ invitationId: INVITATION, userId: INVITEE }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });

  it('refuses an invitation that was already answered', async () => {
    seedInvitation(pendingInvitation({ declined_at: new Date() }));
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.acceptOrgInvitation({ invitationId: INVITATION, userId: INVITEE }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });
});

describe('declineOrgInvitation', () => {
  it('marks the invitation declined and adds no membership', async () => {
    seedInvitation(pendingInvitation());
    const svc = await import('../src/services/org.service.js');
    await svc.declineOrgInvitation({ invitationId: INVITATION, userId: INVITEE });
    expect(
      writes('update', 'org_member_invitations').filter((c) => c.set?.declined_at),
    ).toHaveLength(1);
    expect(writes('insert', 'organization_memberships')).toHaveLength(0);
  });

  it('refuses to decline on behalf of someone else', async () => {
    seedInvitation(pendingInvitation());
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.declineOrgInvitation({ invitationId: INVITATION, userId: SOMEONE_ELSE }),
    ).rejects.toBeInstanceOf(svc.OrgInvitationNotFoundError);
    expect(writes('update', 'org_member_invitations')).toHaveLength(0);
  });
});
