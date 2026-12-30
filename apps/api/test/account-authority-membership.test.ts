import { describe, it, expect, vi, beforeEach } from 'vitest';

// Account authority counts only orgs the caller is still a member of. A role
// row without an organization_memberships row carries no authority, and
// removing a member from an org removes their role row there too.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { resetMockDb, setRows, writes, type Call } from './helpers/table-mock-db.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CALLER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TARGET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KNOWN_ORGS = [ORG_A, ORG_B];

interface Seed {
  memberships: { user_id: string; org_id: string }[];
  roles: { user_id: string; org_id: string; role: string }[];
}

function seed({ memberships, roles }: Seed) {
  const users = [
    { id: CALLER, is_superuser: false },
    { id: TARGET, is_superuser: false },
  ];
  const strs = (call: Call) => call.params.filter((p): p is string => typeof p === 'string');
  const filt = <T extends { user_id: string; org_id: string }>(rows: T[], call: Call) => {
    const ids = strs(call);
    const orgs = ids.filter((p) => KNOWN_ORGS.includes(p));
    return rows.filter(
      (r) => ids.includes(r.user_id) && (orgs.length === 0 || orgs.includes(r.org_id)),
    );
  };
  setRows('users', (call) => users.filter((u) => strs(call).includes(u.id)));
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

const caller = {
  orgId: ORG_A,
  targetUserId: TARGET,
  callerUserId: CALLER,
  callerRole: 'owner',
  callerIsSuperuser: false,
};

beforeEach(() => resetMockDb());

describe('account authority needs a live membership in every target org', () => {
  it('refuses when the caller keeps only a role row in one of the target orgs', async () => {
    // CALLER is no longer a member of ORG_B, but the ORG_B admin role row remains.
    seed({
      memberships: [
        { user_id: CALLER, org_id: ORG_A },
        { user_id: TARGET, org_id: ORG_A },
        { user_id: TARGET, org_id: ORG_B },
      ],
      roles: [
        { user_id: CALLER, org_id: ORG_A, role: 'owner' },
        { user_id: CALLER, org_id: ORG_B, role: 'admin' },
        { user_id: TARGET, org_id: ORG_A, role: 'member' },
        { user_id: TARGET, org_id: ORG_B, role: 'member' },
      ],
    });
    const svc = await import('../src/services/org.service.js');
    const a = await svc.checkGlobalAccountAuthority(caller);
    expect(a.allowed).toBe(false);
    if (!a.allowed) expect(a.reason).toBe('not_admin_everywhere');
  });

  it('allows when the caller is a member and admin of every target org', async () => {
    seed({
      memberships: [
        { user_id: CALLER, org_id: ORG_A },
        { user_id: CALLER, org_id: ORG_B },
        { user_id: TARGET, org_id: ORG_A },
        { user_id: TARGET, org_id: ORG_B },
      ],
      roles: [
        { user_id: CALLER, org_id: ORG_A, role: 'owner' },
        { user_id: CALLER, org_id: ORG_B, role: 'admin' },
        { user_id: TARGET, org_id: ORG_A, role: 'member' },
        { user_id: TARGET, org_id: ORG_B, role: 'member' },
      ],
    });
    const svc = await import('../src/services/org.service.js');
    const a = await svc.checkGlobalAccountAuthority(caller);
    expect(a.allowed).toBe(true);
  });

  it('listOrgsAdministeredBy leaves out orgs without a membership', async () => {
    seed({
      memberships: [{ user_id: CALLER, org_id: ORG_A }],
      roles: [
        { user_id: CALLER, org_id: ORG_A, role: 'owner' },
        { user_id: CALLER, org_id: ORG_B, role: 'admin' },
      ],
    });
    const del = await import('../src/services/user-deletion.service.js');
    expect(await del.listOrgsAdministeredBy(CALLER)).toEqual([ORG_A]);
  });
});

describe('display name and timezone are global account fields', () => {
  const twoOrgTarget: Seed = {
    memberships: [
      { user_id: CALLER, org_id: ORG_A },
      { user_id: TARGET, org_id: ORG_A },
      { user_id: TARGET, org_id: ORG_B },
    ],
    roles: [
      { user_id: CALLER, org_id: ORG_A, role: 'owner' },
      { user_id: TARGET, org_id: ORG_A, role: 'member' },
      { user_id: TARGET, org_id: ORG_B, role: 'owner' },
    ],
  };

  it('updateMemberProfile refuses an owner of one shared org when the member also belongs to another org', async () => {
    seed(twoOrgTarget);
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.updateMemberProfile(ORG_A, TARGET, { display_name: 'Renamed' }, {
        callerUserId: CALLER,
        callerRole: 'owner',
        callerIsSuperuser: false,
      }),
    ).rejects.toBeInstanceOf(svc.InsufficientRankError);
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('updateMemberProfile allows a caller with authority over the whole account', async () => {
    seed({
      memberships: [
        { user_id: CALLER, org_id: ORG_A },
        { user_id: TARGET, org_id: ORG_A },
      ],
      roles: [
        { user_id: CALLER, org_id: ORG_A, role: 'owner' },
        { user_id: TARGET, org_id: ORG_A, role: 'member' },
      ],
    });
    const svc = await import('../src/services/org.service.js');
    await svc.updateMemberProfile(ORG_A, TARGET, { display_name: 'Renamed' }, {
      callerUserId: CALLER,
      callerRole: 'owner',
      callerIsSuperuser: false,
    });
    expect(writes('update', 'users')).toHaveLength(1);
  });
});

describe('removing a member removes their org role row', () => {
  it('removeMember deletes the membership and the org-scope role row', async () => {
    seed({
      memberships: [
        { user_id: CALLER, org_id: ORG_A },
        { user_id: TARGET, org_id: ORG_A },
      ],
      roles: [
        { user_id: CALLER, org_id: ORG_A, role: 'owner' },
        { user_id: TARGET, org_id: ORG_A, role: 'admin' },
      ],
    });
    const svc = await import('../src/services/org.service.js');
    await svc.removeMember(ORG_A, TARGET, { callerRole: 'owner', callerIsSuperuser: false });
    expect(writes('delete', 'organization_memberships')).toHaveLength(1);
    // The org-scope role row, plus the project-scope rows for the org's projects.
    const roleDeletes = writes('delete', 'account_group_memberships');
    expect(roleDeletes).toHaveLength(2);
    expect(roleDeletes.some((d) => [TARGET, 'org', ORG_A].every((p) => d.params.includes(p)))).toBe(true);
    expect(roleDeletes.some((d) => [TARGET, 'project'].every((p) => d.params.includes(p)))).toBe(true);
  });

  it('removeMembership (SuperUser path) deletes the org-scope role row too', async () => {
    const su = await import('../src/services/superuser-users.service.js');
    await su.removeMembership(TARGET, ORG_A);
    expect(writes('delete', 'organization_memberships')).toHaveLength(1);
    const roleDeletes = writes('delete', 'account_group_memberships');
    expect(roleDeletes).toHaveLength(2);
    expect(roleDeletes.some((d) => [TARGET, 'org', ORG_A].every((p) => d.params.includes(p)))).toBe(true);
    expect(roleDeletes.some((d) => [TARGET, 'project'].every((p) => d.params.includes(p)))).toBe(true);
  });
});
