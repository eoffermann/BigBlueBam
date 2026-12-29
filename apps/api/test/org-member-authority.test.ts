import { describe, it, expect, vi, beforeEach } from 'vitest';

// Org admins manage members of their own org, but some member actions reach
// the member's GLOBAL account: password, email, active flag, sessions and
// API keys. Those actions need authority over the whole account:
//   - a non-SuperUser caller may never act on a SuperUser;
//   - the caller must be admin/owner in EVERY org the target belongs to and
//     outrank the target in each of them;
//   - an org admin may never lift a disable that a SuperUser set.
// The allowed path (an admin managing a member who only belongs to the
// admin's own orgs) must keep working.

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
  hash: vi.fn(async () => '$argon2id$stub'),
}));
vi.mock('../src/services/password-generator.service.js', () => ({
  generatePassword: vi.fn(async () => 'generated-password-xyz'),
}));

import { calls, resetMockDb, setRows, writes, type Call } from './helpers/table-mock-db.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CALLER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TARGET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PLATFORM_ADMIN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const KNOWN_ORGS = [ORG_A, ORG_B];

interface World {
  users: Array<Record<string, unknown> & { id: string }>;
  memberships: Array<{ user_id: string; org_id: string }>;
  roles: Array<{ user_id: string; org_id: string; role: string }>;
}

function byUser<T extends Record<string, unknown>>(rows: T[], key: string, call: Call): T[] {
  const ids = call.params.filter((p): p is string => typeof p === 'string');
  const orgs = ids.filter((p) => KNOWN_ORGS.includes(p));
  return rows.filter(
    (r) =>
      ids.includes(r[key] as string) &&
      (orgs.length === 0 || orgs.includes((r.org_id ?? r.scope_id) as string)),
  );
}

function seed(world: World) {
  setRows('users', (call) => {
    const ids = call.params.filter((p): p is string => typeof p === 'string');
    const hit = world.users.filter((u) => ids.includes(u.id));
    return hit.length > 0 ? hit : [];
  });
  setRows('organization_memberships', (call) =>
    byUser(
      world.memberships.map((m) => ({ id: `m-${m.user_id}-${m.org_id}`, version: 1, ...m })),
      'user_id',
      call,
    ),
  );
  // One row shape answers both the role resolver (scope_id + legacy_role)
  // and the "orgs this user administers" lookup (org_id, present only for
  // admin/owner rows, which is what that query's SQL filter selects).
  setRows('account_group_memberships', (call) =>
    byUser(
      world.roles.map((r) => ({
        user_id: r.user_id,
        scope_id: r.org_id,
        legacy_role: r.role,
        org_id: r.role === 'owner' || r.role === 'admin' ? r.org_id : undefined,
      })),
      'user_id',
      call,
    ),
  );
}

function user(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    org_id: ORG_A,
    email: `${id.slice(0, 4)}@example.test`,
    display_name: id.slice(0, 4),
    avatar_url: null,
    password_hash: '$argon2id$existing-hash',
    email_verification_token: null,
    is_active: true,
    is_superuser: false,
    disabled_at: null,
    disabled_by: null,
    created_at: new Date(),
    ...extra,
  };
}

/** Caller owns ORG_A; target is a plain member of ORG_A only. */
function singleOrgWorld(targetExtra: Record<string, unknown> = {}): World {
  return {
    users: [user(CALLER), user(TARGET, targetExtra), user(PLATFORM_ADMIN, { is_superuser: true })],
    memberships: [
      { user_id: CALLER, org_id: ORG_A },
      { user_id: TARGET, org_id: ORG_A },
    ],
    roles: [
      { user_id: CALLER, org_id: ORG_A, role: 'owner' },
      { user_id: TARGET, org_id: ORG_A, role: 'member' },
    ],
  };
}

/** Same as above, but the target also belongs to ORG_B where the caller has no role. */
function twoOrgWorld(targetExtra: Record<string, unknown> = {}): World {
  const w = singleOrgWorld(targetExtra);
  w.memberships.push({ user_id: TARGET, org_id: ORG_B });
  w.roles.push({ user_id: TARGET, org_id: ORG_B, role: 'owner' });
  return w;
}

const ownerOfA = { callerUserId: CALLER, callerRole: 'owner', callerIsSuperuser: false };

function passwordWrites() {
  return writes('update', 'users').filter((c) => c.set && 'password_hash' in c.set);
}

beforeEach(() => {
  resetMockDb();
});

describe('resetMemberPassword needs authority over the whole account', () => {
  it('refuses a SuperUser target for a non-SuperUser org owner', async () => {
    seed(singleOrgWorld({ is_superuser: true }));
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.resetMemberPassword({
        orgId: ORG_A,
        targetUserId: TARGET,
        ...ownerOfA,
        newPassword: 'chosen-password-123',
      }),
    ).rejects.toBeInstanceOf(svc.PasswordResetForbiddenError);
    expect(passwordWrites()).toHaveLength(0);
    expect(writes('delete', 'sessions')).toHaveLength(0);
  });

  it('refuses a target who also belongs to an org the caller does not administer', async () => {
    seed(twoOrgWorld());
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.resetMemberPassword({
        orgId: ORG_A,
        targetUserId: TARGET,
        ...ownerOfA,
        newPassword: 'chosen-password-123',
      }),
    ).rejects.toBeInstanceOf(svc.PasswordResetForbiddenError);
    expect(passwordWrites()).toHaveLength(0);
  });

  it('refuses when the caller administers both orgs but does not outrank the target in one of them', async () => {
    const w = twoOrgWorld();
    w.memberships.push({ user_id: CALLER, org_id: ORG_B });
    // Caller is only an admin of ORG_B, where the target is the owner.
    w.roles.push({ user_id: CALLER, org_id: ORG_B, role: 'admin' });
    seed(w);
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.resetMemberPassword({
        orgId: ORG_A,
        targetUserId: TARGET,
        ...ownerOfA,
        newPassword: 'chosen-password-123',
      }),
    ).rejects.toBeInstanceOf(svc.PasswordResetForbiddenError);
    expect(passwordWrites()).toHaveLength(0);
  });

  it('lets an org owner reset a member who belongs only to orgs the owner runs', async () => {
    seed(singleOrgWorld());
    const svc = await import('../src/services/org.service.js');
    const res = await svc.resetMemberPassword({
      orgId: ORG_A,
      targetUserId: TARGET,
      ...ownerOfA,
      newPassword: 'chosen-password-123',
    });
    expect(res.password).toBe('chosen-password-123');
    expect(res.user.id).toBe(TARGET);
    expect(res.user).not.toHaveProperty('password_hash');
    expect(passwordWrites()).toHaveLength(1);
    expect(writes('delete', 'sessions')).toHaveLength(1);
  });

  it('lets an owner of both orgs reset a member of both', async () => {
    const w = twoOrgWorld();
    w.roles = w.roles.filter((r) => !(r.user_id === TARGET && r.org_id === ORG_B));
    w.roles.push({ user_id: TARGET, org_id: ORG_B, role: 'member' });
    w.memberships.push({ user_id: CALLER, org_id: ORG_B });
    w.roles.push({ user_id: CALLER, org_id: ORG_B, role: 'owner' });
    seed(w);
    const svc = await import('../src/services/org.service.js');
    await svc.resetMemberPassword({
      orgId: ORG_A,
      targetUserId: TARGET,
      ...ownerOfA,
      newPassword: 'chosen-password-123',
    });
    expect(passwordWrites()).toHaveLength(1);
  });

  it('still lets a SuperUser reset any account', async () => {
    seed(twoOrgWorld());
    const svc = await import('../src/services/org.service.js');
    await svc.resetMemberPassword({
      orgId: ORG_A,
      targetUserId: TARGET,
      callerUserId: PLATFORM_ADMIN,
      callerRole: 'member',
      callerIsSuperuser: true,
      newPassword: 'chosen-password-123',
    });
    expect(passwordWrites()).toHaveLength(1);
  });
});

describe('setMemberActive needs authority over the whole account', () => {
  it('refuses to disable a SuperUser for a non-SuperUser org owner', async () => {
    seed(singleOrgWorld({ is_superuser: true }));
    const svc = await import('../src/services/org.service.js');
    await expect(svc.setMemberActive(ORG_A, TARGET, false, ownerOfA)).rejects.toThrow();
    expect(writes('update', 'users')).toHaveLength(0);
    expect(writes('delete', 'sessions')).toHaveLength(0);
  });

  it('refuses to disable an account that also belongs to another org', async () => {
    seed(twoOrgWorld());
    const svc = await import('../src/services/org.service.js');
    await expect(svc.setMemberActive(ORG_A, TARGET, false, ownerOfA)).rejects.toThrow();
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('never lifts a disable that a SuperUser set, even for an owner with full authority', async () => {
    seed(
      singleOrgWorld({ is_active: false, disabled_at: new Date(), disabled_by: PLATFORM_ADMIN }),
    );
    const svc = await import('../src/services/org.service.js');
    await expect(svc.setMemberActive(ORG_A, TARGET, true, ownerOfA)).rejects.toThrow(
      /SuperUser/,
    );
    expect(
      writes('update', 'users').filter((c) => c.set && c.set.is_active === true),
    ).toHaveLength(0);
  });

  it('lets an org owner disable and re-enable a member of their own org', async () => {
    seed(singleOrgWorld());
    const svc = await import('../src/services/org.service.js');
    const off = await svc.setMemberActive(ORG_A, TARGET, false, ownerOfA);
    expect(off).not.toBeNull();
    expect(writes('update', 'users').filter((c) => c.set?.is_active === false)).toHaveLength(1);

    resetMockDb();
    seed(singleOrgWorld({ is_active: false, disabled_at: new Date(), disabled_by: CALLER }));
    const on = await svc.setMemberActive(ORG_A, TARGET, true, ownerOfA);
    expect(on).not.toBeNull();
    expect(writes('update', 'users').filter((c) => c.set?.is_active === true)).toHaveLength(1);
  });
});

describe('other global-account actions use the same authority rule', () => {
  it('forcePasswordChange refuses an account that also belongs to another org', async () => {
    seed(twoOrgWorld());
    const svc = await import('../src/services/org.service.js');
    await expect(svc.forcePasswordChange(ORG_A, TARGET, ownerOfA)).rejects.toThrow();
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('forcePasswordChange works for a member of the caller org only', async () => {
    seed(singleOrgWorld());
    const svc = await import('../src/services/org.service.js');
    const res = await svc.forcePasswordChange(ORG_A, TARGET, ownerOfA);
    expect(res).toEqual({ user_id: expect.any(String), force_password_change: true });
  });

  it('signOutMemberEverywhere refuses a SuperUser target', async () => {
    seed(singleOrgWorld({ is_superuser: true }));
    const svc = await import('../src/services/org.service.js');
    await expect(svc.signOutMemberEverywhere(ORG_A, TARGET, ownerOfA)).rejects.toThrow();
    expect(writes('delete', 'sessions')).toHaveLength(0);
  });

  it('signOutMemberEverywhere works for a member of the caller org only', async () => {
    seed(singleOrgWorld());
    const svc = await import('../src/services/org.service.js');
    const res = await svc.signOutMemberEverywhere(ORG_A, TARGET, ownerOfA);
    expect(res).not.toBeNull();
    expect(writes('delete', 'sessions')).toHaveLength(1);
  });

  it('createMemberApiKey refuses a SuperUser target', async () => {
    seed(singleOrgWorld({ is_superuser: true }));
    const svc = await import('../src/services/org.service.js');
    let result: unknown;
    try {
      result = await svc.createMemberApiKey(
        ORG_A,
        TARGET,
        { name: 'ci', scope: 'read_write' },
        ownerOfA,
      );
    } catch {
      result = null;
    }
    expect((result as { token?: string } | null)?.token).toBeUndefined();
    expect(writes('insert', 'api_keys')).toHaveLength(0);
  });

  it('createMemberApiKey refuses an account that also belongs to another org', async () => {
    seed(twoOrgWorld());
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.createMemberApiKey(ORG_A, TARGET, { name: 'ci', scope: 'read' }, ownerOfA),
    ).rejects.toThrow();
    expect(writes('insert', 'api_keys')).toHaveLength(0);
  });

  it('createMemberApiKey works for a member of the caller org only', async () => {
    seed(singleOrgWorld());
    const svc = await import('../src/services/org.service.js');
    const res = await svc.createMemberApiKey(
      ORG_A,
      TARGET,
      { name: 'ci', scope: 'read' },
      ownerOfA,
    );
    expect(res?.token).toMatch(/^bbam_/);
    expect(writes('insert', 'api_keys')).toHaveLength(1);
  });
});

describe('checkAdminDeletionEligibility', () => {
  it('requires outranking the target in every org, not just being admin there', async () => {
    const w = twoOrgWorld();
    w.memberships.push({ user_id: CALLER, org_id: ORG_B });
    w.roles.push({ user_id: CALLER, org_id: ORG_B, role: 'admin' });
    seed(w);
    const del = await import('../src/services/user-deletion.service.js');
    expect(await del.checkAdminDeletionEligibility(CALLER, false, TARGET)).toMatchObject({
      eligible: false,
      reason: 'insufficient_rank',
    });
  });

  it('allows an owner of every org the member belongs to', async () => {
    seed(singleOrgWorld());
    const del = await import('../src/services/user-deletion.service.js');
    expect(await del.checkAdminDeletionEligibility(CALLER, false, TARGET)).toMatchObject({
      eligible: true,
    });
  });
});

describe('checkGlobalAccountAuthority', () => {
  it('reports why an action is refused', async () => {
    const svc = await import('../src/services/org.service.js');

    seed(singleOrgWorld({ is_superuser: true }));
    expect(
      await svc.checkGlobalAccountAuthority({ orgId: ORG_A, targetUserId: TARGET, ...ownerOfA }),
    ).toMatchObject({ allowed: false, reason: 'is_superuser' });

    resetMockDb();
    seed(twoOrgWorld());
    expect(
      await svc.checkGlobalAccountAuthority({ orgId: ORG_A, targetUserId: TARGET, ...ownerOfA }),
    ).toMatchObject({ allowed: false, reason: 'not_admin_everywhere' });

    resetMockDb();
    seed({ ...singleOrgWorld(), memberships: [{ user_id: CALLER, org_id: ORG_A }] });
    expect(
      await svc.checkGlobalAccountAuthority({ orgId: ORG_A, targetUserId: TARGET, ...ownerOfA }),
    ).toMatchObject({ allowed: false, reason: 'target_not_found' });

    resetMockDb();
    seed(singleOrgWorld());
    expect(
      await svc.checkGlobalAccountAuthority({ orgId: ORG_A, targetUserId: TARGET, ...ownerOfA }),
    ).toMatchObject({ allowed: true });
    expect(calls.some((c) => c.op !== 'select')).toBe(false);
  });
});
