import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { resolve } from '@bigbluebam/permissions';

// Removing someone from an org must take their role in that org with it.
// The role lives in the org-scope account_group_memberships row, so the
// removal paths delete that row in the same transaction as the membership,
// end the sessions acting in that org, and clear the cached permission
// context so the very next check no longer sees the old role.

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG_ID = '66666666-6666-4666-8666-666666666666';
const ADMIN_GROUP = '22222222-2222-4222-8222-222222222222';
const MEMBER_GROUP = '33333333-3333-4333-8333-333333333333';
const PERM = 'bam.org_member.remove';

type Row = Record<string, unknown>;

const { state } = vi.hoisted(() => ({
  state: {
    memberships: [] as Array<{ user_id: string; org_id: string; is_default: boolean; joined_at: Date }>,
    groups: [] as Array<{ user_id: string; group_id: string; scope_type: string; scope_id: string }>,
    sessions: [] as Array<{ id: string; user_id: string; active_org_id: string | null }>,
    // account_permissions: per-account overrides and detach snapshots.
    overrides: [] as Array<{
      user_id: string;
      scope_type: string;
      scope_id: string;
      permission_id: string;
      granted: boolean;
      is_snapshot: boolean;
    }>,
  },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://x:y@localhost:5432/z' },
}));

vi.mock('../src/db/index.js', async () => {
  const { getTableName } = await import('drizzle-orm');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LEGACY: Record<string, string> = {
    '22222222-2222-4222-8222-222222222222': 'admin',
    '33333333-3333-4333-8333-333333333333': 'member',
  };
  const DEFAULTS: Record<string, Array<{ group_id: string; permission_id: string; granted: boolean }>> = {
    '22222222-2222-4222-8222-222222222222': [
      { group_id: '22222222-2222-4222-8222-222222222222', permission_id: 'bam.org_member.remove', granted: true },
    ],
    '33333333-3333-4333-8333-333333333333': [
      { group_id: '33333333-3333-4333-8333-333333333333', permission_id: 'bam.org_member.remove', granted: false },
    ],
  };

  // Tiny condition matcher: a row matches when every uuid the condition
  // mentions is one of the row's own uuid values. Enough for the single
  // user/org lookups these code paths make.
  const uuidsIn = (cond: unknown): string[] => {
    if (!cond) return [];
    const q = dialect.sqlToQuery(cond as never);
    return q.params.filter((p): p is string => typeof p === 'string' && UUID.test(p));
  };
  const matches = (row: Row, uuids: string[]) => {
    const own = new Set(Object.values(row).filter((v) => typeof v === 'string'));
    return uuids.every((u) => own.has(u));
  };

  const tableRows = (name: string): Row[] => {
    if (name === 'organization_memberships') return state.memberships as unknown as Row[];
    if (name === 'account_group_memberships') {
      return state.groups.map((g) => ({ ...g, detached_at: null, legacy_role: LEGACY[g.group_id] ?? null }));
    }
    if (name === 'sessions') return state.sessions as unknown as Row[];
    if (name === 'account_permissions') return state.overrides as unknown as Row[];
    if (name === 'permission_group_defaults') {
      return Object.values(DEFAULTS).flat() as unknown as Row[];
    }
    return [];
  };

  const select = () => {
    let name = '';
    let cond: unknown = null;
    const chain: Record<string, unknown> = {};
    chain.from = (table: unknown) => {
      name = getTableName(table as never);
      return chain;
    };
    chain.where = (c: unknown) => {
      cond = c;
      return chain;
    };
    for (const m of ['limit', 'innerJoin', 'leftJoin', 'orderBy']) chain[m] = () => chain;
    chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      const uuids = uuidsIn(cond);
      let rows = tableRows(name);
      if (name === 'permission_group_defaults') {
        rows = rows.filter((r) => uuids.includes(r.group_id as string));
      } else {
        rows = rows.filter((r) => matches(r, uuids));
      }
      return Promise.resolve(rows).then(res, rej);
    };
    return chain;
  };

  const del = (table: unknown) => {
    const name = getTableName(table as never);
    let removed: Row[] = [];
    const run = (cond: unknown) => {
      const uuids = uuidsIn(cond);
      if (name === 'organization_memberships') {
        removed = state.memberships.filter((r) => matches(r as unknown as Row, uuids)) as unknown as Row[];
        state.memberships = state.memberships.filter((r) => !matches(r as unknown as Row, uuids));
      } else if (name === 'account_group_memberships') {
        // Honour the scope_type the condition names ('org' or 'project'),
        // so a delete of project-scope rows leaves org-scope rows alone.
        const scopes = dialect
          .sqlToQuery(cond as never)
          .params.filter((p): p is string => p === 'org' || p === 'project');
        const hit = (r: Row) =>
          matches(r, uuids) && (scopes.length === 0 || scopes.includes(r.scope_type as string));
        removed = state.groups.filter((r) => hit(r as unknown as Row)) as unknown as Row[];
        state.groups = state.groups.filter((r) => !hit(r as unknown as Row));
      } else if (name === 'account_permissions') {
        removed = state.overrides.filter((r) => matches(r as unknown as Row, uuids)) as unknown as Row[];
        state.overrides = state.overrides.filter((r) => !matches(r as unknown as Row, uuids));
      } else if (name === 'sessions') {
        removed = state.sessions.filter((r) => matches(r as unknown as Row, uuids)) as unknown as Row[];
        state.sessions = state.sessions.filter((r) => !matches(r as unknown as Row, uuids));
      }
    };
    return {
      where: (cond: unknown) => {
        run(cond);
        return {
          returning: async () => removed,
          then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(undefined).then(res, rej),
        };
      },
    };
  };

  // orgIdsForUser: every org the user has a membership or org group in.
  const execute = async () => {
    const ids = new Set<string>();
    for (const m of state.memberships) if (m.user_id === '11111111-1111-4111-8111-111111111111') ids.add(m.org_id);
    for (const g of state.groups) if (g.user_id === '11111111-1111-4111-8111-111111111111') ids.add(g.scope_id);
    return [...ids].map((org_id) => ({ org_id }));
  };

  // Updates: membership flags (is_default) are applied; others are no-ops.
  const update = (table: unknown) => {
    const name = getTableName(table as never);
    return {
      set: (vals: Row) => ({
        where: (cond: unknown) => {
          const uuids = uuidsIn(cond);
          if (name === 'organization_memberships') {
            for (const m of state.memberships) {
              if (matches(m as unknown as Row, uuids) && typeof vals.is_default === 'boolean') {
                m.is_default = vals.is_default;
              }
            }
          }
          return Promise.resolve(undefined);
        },
      }),
    };
  };

  const db: Record<string, unknown> = { select, delete: del, update, execute };
  db.transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  return { db, connection: { end: vi.fn() } };
});

import { bindPermissionsCache, loadPermissionContext } from '../src/services/permissions.service.js';
import { resolveUserOrgRole } from '../src/services/role-resolver.js';
import { removeMember } from '../src/services/org.service.js';
import { removeMembership } from '../src/services/superuser-users.service.js';

function request(orgId: string): FastifyRequest {
  return {
    user: { id: USER_ID, is_superuser: false, kind: 'human', api_key_scope: null, active_org_id: orgId },
  } as unknown as FastifyRequest;
}

async function decision(orgId = ORG_ID): Promise<string> {
  const ctx = await loadPermissionContext(request(orgId));
  return resolve(ctx!, PERM, { org_id: orgId, project_id: null }).decision;
}

function seedAdmin(alsoMemberOfOtherOrg: boolean) {
  state.memberships = [{ user_id: USER_ID, org_id: ORG_ID, is_default: true, joined_at: new Date(0) }];
  state.groups = [{ user_id: USER_ID, group_id: ADMIN_GROUP, scope_type: 'org', scope_id: ORG_ID }];
  state.sessions = [
    { id: 'sess-org', user_id: USER_ID, active_org_id: ORG_ID },
    { id: 'sess-default', user_id: USER_ID, active_org_id: null },
  ];
  state.overrides = [];
  if (alsoMemberOfOtherOrg) {
    state.memberships.push({ user_id: USER_ID, org_id: OTHER_ORG_ID, is_default: false, joined_at: new Date(1) });
    state.groups.push({ user_id: USER_ID, group_id: MEMBER_GROUP, scope_type: 'org', scope_id: OTHER_ORG_ID });
    state.sessions.push({ id: 'sess-other', user_id: USER_ID, active_org_id: OTHER_ORG_ID });
  }
}

describe('removing a member from an org', () => {
  beforeEach(() => {
    bindPermissionsCache(null);
  });

  it('removeMember: the next permission check no longer sees the old role', async () => {
    seedAdmin(false);
    expect(await decision()).toBe('allow'); // cached as Admin
    const removed = await removeMember(ORG_ID, USER_ID, { callerRole: 'owner', callerIsSuperuser: true });
    expect(removed).not.toBeNull();
    expect(await decision()).toBe('deny');
    // The role row is gone too, so nothing can read Admin back for this org.
    expect(await resolveUserOrgRole(USER_ID, ORG_ID)).toBeNull();
  });

  it('removeMember: a user left with no org loses every session', async () => {
    seedAdmin(false);
    await removeMember(ORG_ID, USER_ID, { callerRole: 'owner', callerIsSuperuser: true });
    expect(state.sessions).toEqual([]);
  });

  it('removeMember: a multi-org user keeps their other org and its sessions', async () => {
    seedAdmin(true);
    await removeMember(ORG_ID, USER_ID, { callerRole: 'owner', callerIsSuperuser: true });
    expect(state.sessions.map((s) => s.id).sort()).toEqual(['sess-default', 'sess-other']);
    expect(await resolveUserOrgRole(USER_ID, OTHER_ORG_ID)).toBe('member');
    expect(state.memberships.map((m) => m.org_id)).toEqual([OTHER_ORG_ID]);
  });

  it('removeMember: a member re-added with a lower role does not get an old snapshot grant back', async () => {
    seedAdmin(true);
    // The Admin group was detached at some point, which snapshots its
    // defaults into account_permissions for the org scope.
    state.overrides = [
      { user_id: USER_ID, scope_type: 'org', scope_id: ORG_ID, permission_id: PERM, granted: true, is_snapshot: true },
      // A grant in the member's other org is not touched.
      { user_id: USER_ID, scope_type: 'org', scope_id: OTHER_ORG_ID, permission_id: PERM, granted: true, is_snapshot: false },
    ];
    expect(await decision()).toBe('allow');

    await removeMember(ORG_ID, USER_ID, { callerRole: 'owner', callerIsSuperuser: true });

    // Re-added later as a plain member.
    state.memberships.push({ user_id: USER_ID, org_id: ORG_ID, is_default: false, joined_at: new Date(2) });
    state.groups.push({ user_id: USER_ID, group_id: MEMBER_GROUP, scope_type: 'org', scope_id: ORG_ID });

    expect(await decision()).toBe('deny');
    expect(state.overrides.map((o) => o.scope_id)).toEqual([OTHER_ORG_ID]);
    expect(await decision(OTHER_ORG_ID)).toBe('allow');
  });

  it('SuperUser removeMembership: the next permission check no longer sees the old role', async () => {
    seedAdmin(false);
    expect(await decision()).toBe('allow');
    await removeMembership(USER_ID, ORG_ID);
    expect(await decision()).toBe('deny');
    expect(await resolveUserOrgRole(USER_ID, ORG_ID)).toBeNull();
    expect(state.sessions).toEqual([]);
  });
});
