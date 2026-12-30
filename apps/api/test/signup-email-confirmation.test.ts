import { describe, it, expect, vi, beforeEach } from 'vitest';

// Public signup does not prove the registrant receives mail at the address
// they typed. A self-registered account therefore starts with
// email_verified = false and a confirmation token, and an org invitation
// addressed to that email never turns into a membership for it: inviting an
// existing account only records a pending invitation, and an unconfirmed
// account can neither see nor answer it.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, LOG_LEVEL: 'silent' } };
});
vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRole: vi.fn(async () => 'member'),
  setUserOrgRole: vi.fn(async () => undefined),
  resolveOrgUserRoles: vi.fn(async () => new Map()),
}));
vi.mock('../src/services/priorities.service.js', () => ({
  seedDefaultPriorities: vi.fn(async () => undefined),
}));
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
  hash: vi.fn(async () => '$argon2id$stub'),
}));

import { calls, resetMockDb, setRows, writes } from './helpers/table-mock-db.js';
import { register, confirmAccountEmail, reissueEmailVerificationToken } from '../src/services/auth.service.js';
import { inviteMember } from '../src/services/org.service.js';

const UNCONFIRMED = {
  id: '00000000-0000-4000-8000-00000000dead',
  org_id: '00000000-0000-4000-8000-0000000000a1',
  email: 'new.hire@company.example',
  display_name: 'Registrant',
  avatar_url: null,
  password_hash: '$argon2id$registrant',
  is_active: true,
  is_superuser: false,
  email_verified: false,
  created_at: new Date(),
};

beforeEach(() => {
  resetMockDb();
});

describe('self-registration', () => {
  it('creates the account unconfirmed, with a confirmation token', async () => {
    const res = await register({
      email: 'new.hire@company.example',
      password: 'registrant-password-123',
      display_name: 'Registrant',
      org_name: 'Registrant Org',
    });

    const userInsert = calls.find((c) => c.op === 'insert' && c.table === 'users');
    expect(userInsert).toBeDefined();
    const values = userInsert!.values as Record<string, unknown>;
    expect(values.email_verified).toBe(false);
    expect(typeof values.email_verification_token).toBe('string');
    expect((values.email_verification_token as string).length).toBeGreaterThanOrEqual(32);
    expect(values.email_verification_sent_at).toBeInstanceOf(Date);
    expect(res.verificationToken).toBe(values.email_verification_token);
  });

  it('still makes the registrant owner of their own new org', async () => {
    const roles = await import('../src/services/role-resolver.js');
    await register({
      email: 'someone@company.example',
      password: 'registrant-password-123',
      display_name: 'Someone',
      org_name: 'Someone Org',
    });
    expect(writes('insert', 'organization_memberships')).toHaveLength(1);
    expect(vi.mocked(roles.setUserOrgRole)).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      'owner',
      {},
      expect.anything(),
    );
  });
});

describe('confirming the address', () => {
  it('confirmAccountEmail marks the address confirmed, only without a pending change', async () => {
    await confirmAccountEmail(UNCONFIRMED.id);
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).toMatchObject({ email_verified: true });
    expect(upd[0]!.params).toContain(UNCONFIRMED.id);
  });

  it('reissueEmailVerificationToken returns a new token for an unconfirmed account', async () => {
    const { setUpdateImpl } = await import('./helpers/table-mock-db.js');
    setRows('users', [{ email_verified: false, pending_email: null }]);
    setUpdateImpl('users', () => [{ id: UNCONFIRMED.id }]);
    const res = await reissueEmailVerificationToken(UNCONFIRMED.id);
    expect(res.status).toBe('issued');
    const token = res.status === 'issued' ? res.token : '';
    expect(token.length).toBeGreaterThanOrEqual(32);
    const upd = writes('update', 'users');
    expect(upd[0]!.set).toMatchObject({ email_verification_token: token });
    expect(upd[0]!.params).toEqual(expect.arrayContaining([UNCONFIRMED.id, false]));
  });

  it('reissueEmailVerificationToken reports an already confirmed address and writes nothing', async () => {
    setRows('users', [{ email_verified: true, pending_email: null }]);
    expect(await reissueEmailVerificationToken(UNCONFIRMED.id)).toEqual({ status: 'already_verified' });
    expect(writes('update', 'users')).toHaveLength(0);
  });
});

describe('an unconfirmed account invited by its address', () => {
  it('gets only a pending invitation, and cannot accept it', async () => {
    const svc = await import('../src/services/org.service.js');
    setRows('users', [UNCONFIRMED]);
    setRows('organization_memberships', []);
    const res = await inviteMember(
      '00000000-0000-4000-8000-0000000000b1',
      'new.hire@company.example',
      'admin',
    );
    expect(res.kind).toBe('pending');
    const invitationId = res.kind === 'pending' ? res.invitation.id : '';

    setRows('org_member_invitations', [
      {
        id: invitationId,
        org_id: '00000000-0000-4000-8000-0000000000b1',
        user_id: UNCONFIRMED.id,
        invited_email: 'new.hire@company.example',
        role: 'admin',
        project_ids: [],
        invited_by: null,
        expires_at: new Date(Date.now() + 86_400_000),
        accepted_at: null,
        declined_at: null,
      },
    ]);
    setRows('organizations', [{ id: '00000000-0000-4000-8000-0000000000b1' }]);
    await expect(
      svc.acceptOrgInvitation({ invitationId, userId: UNCONFIRMED.id }),
    ).rejects.toBeInstanceOf(svc.InviteeEmailNotVerifiedError);

    const attached = calls.filter(
      (c) =>
        c.op === 'insert' &&
        c.table === 'organization_memberships' &&
        (c.values as Record<string, unknown> | undefined)?.user_id === UNCONFIRMED.id,
    );
    expect(attached).toHaveLength(0);
  });
});
