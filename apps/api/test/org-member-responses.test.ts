import { describe, it, expect, vi, beforeEach } from 'vitest';

// Member-management results are sent straight back to the admin as `data`.
// They must carry the member's public profile only: never the global
// password hash or a pending email-verification token.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
}));

import { resetMockDb, setRows, setUpdateImpl } from './helpers/table-mock-db.js';

const ORG = '71717171-7171-4717-8717-717171717171';
const CALLER = '70707070-7070-4707-8707-707070707070';
const TARGET = '72727272-7272-4727-8727-727272727272';
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$memberhash';
const VERIFY_TOKEN = 'member-email-verification-token';

const userRow = {
  id: TARGET,
  org_id: ORG,
  email: 'member@example.test',
  display_name: 'Member',
  avatar_url: null,
  password_hash: HASH,
  timezone: 'UTC',
  is_active: true,
  is_superuser: false,
  email_verified: true,
  pending_email: 'new@example.test',
  email_verification_token: VERIFY_TOKEN,
  force_password_change: false,
  created_at: new Date(),
};

function expectNoSecrets(result: unknown) {
  expect(result).not.toBeNull();
  expect(result).not.toHaveProperty('password_hash');
  expect(result).not.toHaveProperty('email_verification_token');
  const s = JSON.stringify(result);
  expect(s).not.toContain(HASH);
  expect(s).not.toContain(VERIFY_TOKEN);
}

beforeEach(() => {
  resetMockDb();
  setRows('organization_memberships', [
    { id: 'm1', version: 3, user_id: TARGET, org_id: ORG },
    { id: 'm0', version: 1, user_id: CALLER, org_id: ORG },
  ]);
  setRows('account_group_memberships', [
    { legacy_role: 'member', scope_id: ORG, user_id: TARGET },
  ]);
  setRows('users', [userRow]);
  setUpdateImpl('users', (call) => [{ ...userRow, ...(call.set ?? {}) }]);
});

describe('member-management results carry no credentials', () => {
  it('updateMemberRole', async () => {
    const svc = await import('../src/services/org.service.js');
    const result = await svc.updateMemberRole(ORG, TARGET, 'viewer', {
      callerRole: 'owner',
      callerIsSuperuser: false,
    });
    expectNoSecrets(result);
    expect(result).toMatchObject({ id: TARGET, email: 'member@example.test', role: 'viewer' });
  });

  it('updateMemberProfile', async () => {
    const svc = await import('../src/services/org.service.js');
    const result = await svc.updateMemberProfile(
      ORG,
      TARGET,
      { display_name: 'Renamed' },
      { callerUserId: CALLER, callerRole: 'owner', callerIsSuperuser: true },
    );
    expectNoSecrets(result);
    expect(result).toMatchObject({ id: TARGET, display_name: 'Renamed' });
  });

  it('resetMemberPassword (SuperUser caller)', async () => {
    const svc = await import('../src/services/org.service.js');
    const result = await svc.resetMemberPassword({
      orgId: ORG,
      targetUserId: TARGET,
      callerUserId: CALLER,
      callerIsSuperuser: true,
      callerRole: 'owner',
      newPassword: 'chosen-password-123',
    });
    expectNoSecrets(result.user);
  });

  it('toPublicUser drops every credential column', async () => {
    const svc = await import('../src/services/org.service.js');
    const pub = svc.toPublicUser(userRow as never);
    expectNoSecrets(pub);
    expect(pub).not.toHaveProperty('pending_email');
    expect(pub).toMatchObject({ id: TARGET, email: 'member@example.test' });
  });
});
