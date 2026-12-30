import { describe, it, expect, vi, beforeEach } from 'vitest';

// Removing a member also removes their per-account permission rows
// (account_permissions: explicit overrides and the snapshots written when a
// group is detached) at the removed org's scope and at the scope of each of
// its projects, plus their project-scope group rows for those projects. The
// resolver lets those rows win over the group default, so if they stayed, a
// member re-added later as Viewer would get their old grants back.

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', SESSION_TTL_SECONDS: 604800 },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

import { reset, state, db, type DbCall } from './helpers/table-db-mock.js';
import { clearOrgScopedGrants, revokeOrgMembership } from '../src/services/role-resolver.js';
import { softDeleteUser } from '../src/services/user-deletion.service.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';

function deletesOf(table: string): DbCall[] {
  return state.calls.filter((c) => c.op === 'delete' && c.table === table);
}

describe('removing a member clears their grants in that org', () => {
  let removedRow: unknown[];

  beforeEach(() => {
    removedRow = [{ id: 'om1', user_id: USER, org_id: ORG_A, is_default: true }];
    reset((call) => {
      if (call.op === 'delete' && call.table === 'organization_memberships') return removedRow;
      if (call.op === 'select' && call.table === 'organization_memberships') {
        return [{ org_id: ORG_B, is_default: true, joined_at: new Date(0) }];
      }
      return [];
    });
  });

  it("deletes the user's overrides and snapshots at the org and its projects", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await revokeOrgMembership(USER, ORG_A, db as any);

    const permDeletes = deletesOf('account_permissions');
    expect(permDeletes).toHaveLength(1);
    const where = permDeletes[0]!.whereText ?? '';
    expect(where).toContain(USER);
    expect(where).toContain('"org"');
    expect(where).toContain(ORG_A);
    expect(where).toContain('"project"');
    // Only the removed org: grants in the member's other org stay.
    expect(where).not.toContain(ORG_B);

    // The project scope is the removed org's projects.
    const projectLookups = state.calls.filter(
      (c) => c.op === 'select' && c.table === 'projects' && (c.whereText ?? '').includes(ORG_A),
    );
    expect(projectLookups.length).toBeGreaterThanOrEqual(2);
  });

  it("deletes the user's project-scope group rows for the org's projects", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await revokeOrgMembership(USER, ORG_A, db as any);

    const groupDeletes = deletesOf('account_group_memberships');
    const projectScope = groupDeletes.filter((c) => (c.whereText ?? '').includes('"project"'));
    const orgScope = groupDeletes.filter((c) => (c.whereText ?? '').includes('"org"'));
    expect(projectScope).toHaveLength(1);
    expect(projectScope[0]!.whereText).toContain(USER);
    expect(orgScope).toHaveLength(1);
    expect(orgScope[0]!.whereText).toContain(ORG_A);
    expect(orgScope[0]!.whereText).not.toContain(ORG_B);
  });

  it('touches no permission rows when the user was not a member', async () => {
    removedRow = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await revokeOrgMembership(USER, ORG_A, db as any);
    expect(res).toBeNull();
    expect(deletesOf('account_permissions')).toHaveLength(0);
    expect(deletesOf('account_group_memberships')).toHaveLength(0);
  });

  it("account deletion clears the user's overrides and snapshots everywhere", async () => {
    reset((call) => {
      if (call.op === 'select' && call.table === 'users') {
        return [{ id: USER, email: 'gone@example.com', is_superuser: false }];
      }
      return [];
    });
    await softDeleteUser({ targetUserId: USER, actorUserId: 'actor-1', actorIsSuperuser: true });
    const permDeletes = deletesOf('account_permissions');
    expect(permDeletes).toHaveLength(1);
    expect(permDeletes[0]!.whereText).toContain(USER);
  });

  it("org deletion clears every user's grants in the org", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await clearOrgScopedGrants(ORG_A, null, db as any);
    const permDeletes = deletesOf('account_permissions');
    expect(permDeletes).toHaveLength(1);
    expect(permDeletes[0]!.whereText).toContain(ORG_A);
    expect(permDeletes[0]!.whereText).not.toContain(USER);
    expect(deletesOf('account_group_memberships')).toHaveLength(1);
  });
});
