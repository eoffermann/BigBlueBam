/**
 * Per-org role resolver (Wave E.F).
 *
 * After migration 0159 dropped users.role and organization_memberships.role,
 * the canonical source of truth for a user's role within an org is the
 * account_group_memberships table joined to permission_groups.legacy_role
 * with scope_type='org' and scope_id=<org_id>.
 *
 * This module is the single place that performs the join. Callers should
 * NEVER read role from users or organization_memberships (those columns no
 * longer exist) and should NEVER write role to organization_memberships
 * (the column no longer exists). To change a user's role within an org,
 * update or insert a row in account_group_memberships pointing at the
 * appropriate built-in group (BUILTIN_GROUP_IDS).
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import { membershipOrgRole } from '@bigbluebam/shared';
import { db as defaultDb } from '../db/index.js';
import {
  accountGroupMemberships,
  accountPermissions,
  permissionGroups,
} from '../db/schema/permissions.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { sessions } from '../db/schema/sessions.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { projects } from '../db/schema/projects.js';
import { users } from '../db/schema/users.js';
import { invalidatePermissionsAfterWrite } from './permissions.service.js';
import { revokeHelpdeskAgentKeys } from './helpdesk-agent-keys.js';

// Fixed UUIDs of the five built-in permission groups (seeded by migration
// 0146). Used to translate a legacy role string into a group_id when
// inserting account_group_memberships rows.
export const BUILTIN_GROUP_IDS = {
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  guest: '55555555-5555-4555-8555-555555555555',
} as const satisfies Record<string, string>;

export type BuiltinRole = keyof typeof BUILTIN_GROUP_IDS;

export function builtinGroupIdForRole(role: string): string {
  const id = (BUILTIN_GROUP_IDS as Record<string, string | undefined>)[role];
  if (!id) {
    throw new Error(`Unknown legacy role: ${role}`);
  }
  return id;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DbLike = typeof defaultDb | PgTransaction<any, any, any>;

/**
 * Returns the legacy_role for one (user, org) pair, or null if the user
 * has no org-scope group membership for that org. Detached snapshots still
 * return the group's legacy_role — they remain pinned to whichever group
 * they were attached to at detach time.
 */
export async function resolveUserOrgRole(
  userId: string,
  orgId: string,
  dbInstance: DbLike = defaultDb,
): Promise<string | null> {
  const [row] = await dbInstance
    .select({ legacy_role: permissionGroups.legacy_role })
    .from(accountGroupMemberships)
    .innerJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(
      and(
        eq(accountGroupMemberships.user_id, userId),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, orgId),
      ),
    )
    .limit(1);
  return row?.legacy_role ?? null;
}

/**
 * The org role one (user, org) membership carries, as membershipOrgRole
 * (@bigbluebam/shared) reads it: the built-in group's role, 'member' for a
 * custom group (no built-in role), or null when the user has no org-scope
 * group row for that org. Callers treat null as 'guest' (fail closed).
 */
export async function resolveMembershipRole(
  userId: string,
  orgId: string,
  dbInstance: DbLike = defaultDb,
): Promise<string | null> {
  const [row] = await dbInstance
    .select({ legacy_role: permissionGroups.legacy_role })
    .from(accountGroupMemberships)
    .innerJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(
      and(
        eq(accountGroupMemberships.user_id, userId),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, orgId),
      ),
    )
    .limit(1);
  return row ? membershipOrgRole(true, row.legacy_role) : null;
}

/**
 * Returns a map of org_id → role for every org a user has an org-scope
 * group row in, as membershipOrgRole reads it (a custom group is 'member').
 * An org with no group row has no entry; callers treat it as 'guest'. Used
 * by the auth hook to build OrgMembership[].role in one query.
 */
export async function resolveUserOrgRoles(
  userId: string,
  dbInstance: DbLike = defaultDb,
): Promise<Map<string, string>> {
  const rows = await dbInstance
    .select({
      scope_id: accountGroupMemberships.scope_id,
      legacy_role: permissionGroups.legacy_role,
    })
    .from(accountGroupMemberships)
    .innerJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(
      and(
        eq(accountGroupMemberships.user_id, userId),
        eq(accountGroupMemberships.scope_type, 'org'),
      ),
    );
  const out = new Map<string, string>();
  for (const r of rows) {
    if (r.scope_id) out.set(r.scope_id, membershipOrgRole(true, r.legacy_role));
  }
  return out;
}

/**
 * Returns a map of user_id → legacy_role for every user grouped into the
 * given org. Used by listOrgMembers and similar bulk reads.
 */
export async function resolveOrgUserRoles(
  orgId: string,
  userIds: string[] | null,
  dbInstance: DbLike = defaultDb,
): Promise<Map<string, string>> {
  if (userIds && userIds.length === 0) return new Map();
  const whereConds = [
    eq(accountGroupMemberships.scope_type, 'org'),
    eq(accountGroupMemberships.scope_id, orgId),
  ];
  if (userIds) whereConds.push(inArray(accountGroupMemberships.user_id, userIds));
  const rows = await dbInstance
    .select({
      user_id: accountGroupMemberships.user_id,
      legacy_role: permissionGroups.legacy_role,
    })
    .from(accountGroupMemberships)
    .innerJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(and(...whereConds));
  const out = new Map<string, string>();
  for (const r of rows) {
    if (r.legacy_role) out.set(r.user_id, r.legacy_role);
  }
  return out;
}

/**
 * Upsert the user's org-scope group membership to the built-in group for
 * the given legacy role. If the user already has a row at this scope, the
 * group_id is updated; otherwise a fresh row is inserted. Idempotent.
 *
 * Wave E.F: this replaces the dropped `organization_memberships.role`
 * column as the write path for role changes.
 */
export async function setUserOrgRole(
  userId: string,
  orgId: string,
  role: string,
  opts: { grantedBy?: string | null } = {},
  dbInstance: DbLike = defaultDb,
): Promise<void> {
  const groupId = builtinGroupIdForRole(role);
  await dbInstance
    .insert(accountGroupMemberships)
    .values({
      user_id: userId,
      group_id: groupId,
      scope_type: 'org',
      scope_id: orgId,
      granted_by: opts.grantedBy ?? null,
    })
    .onConflictDoUpdate({
      target: [
        accountGroupMemberships.user_id,
        accountGroupMemberships.scope_type,
        accountGroupMemberships.scope_id,
      ],
      set: {
        group_id: groupId,
        granted_at: sql`now()`,
        granted_by: opts.grantedBy ?? null,
        // Re-attach: clearing detached_at puts the row back into "live"
        // mode so the resolver reads new group defaults instead of the
        // stale snapshot.
        detached_at: null,
        detached_by: null,
      },
    });
  // A role change must be visible to the very next permission check, not
  // after the 5-minute context cache expires. The org lookup runs on the
  // caller's transaction when there is one.
  await invalidatePermissionsAfterWrite(userId, orgId, dbInstance);
}

/**
 * Remove the user's org-scope group membership. Used by removeMember /
 * de-provisioning paths. Idempotent — silently succeeds when no row
 * exists.
 */
export async function clearUserOrgRole(
  userId: string,
  orgId: string,
  dbInstance: DbLike = defaultDb,
): Promise<void> {
  await dbInstance
    .delete(accountGroupMemberships)
    .where(
      and(
        eq(accountGroupMemberships.user_id, userId),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, orgId),
      ),
    );
  await invalidatePermissionsAfterWrite(userId, orgId, dbInstance);
}

/**
 * Delete the permission rows that grant access inside one org: per-account
 * overrides and snapshots (account_permissions) at the org's scope and at
 * the scope of each of its projects, and project-scope group rows for its
 * projects. With `userId` only that user's rows go; with null, every
 * user's rows in the org go (org deletion).
 *
 * The resolver lets an account_permissions row win over the group default
 * even while the group row is live, and detaching a group snapshots every
 * default into account_permissions. Leaving these rows behind would hand a
 * re-added member their old grants regardless of the role chosen then.
 *
 * The org-scope group row itself is handled by clearUserOrgRole (one user)
 * or by the org delete route (all users).
 */
export async function clearOrgScopedGrants(
  orgId: string,
  userId: string | null,
  tx: DbLike,
): Promise<void> {
  const orgProjectIds = () =>
    tx.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId));

  const grantScope = or(
    and(eq(accountPermissions.scope_type, 'org'), eq(accountPermissions.scope_id, orgId)),
    and(
      eq(accountPermissions.scope_type, 'project'),
      inArray(accountPermissions.scope_id, orgProjectIds()),
    ),
  );
  await tx
    .delete(accountPermissions)
    .where(userId ? and(eq(accountPermissions.user_id, userId), grantScope) : grantScope);

  const projectGroupScope = and(
    eq(accountGroupMemberships.scope_type, 'project'),
    inArray(accountGroupMemberships.scope_id, orgProjectIds()),
  );
  await tx
    .delete(accountGroupMemberships)
    .where(
      userId
        ? and(eq(accountGroupMemberships.user_id, userId), projectGroupScope)
        : projectGroupScope,
    );
}

/**
 * Remove a user from one org, with everything that granted them access
 * there:
 *   - the organization_memberships row;
 *   - the org-scope group row that carries their role, their per-account
 *     overrides and snapshots at the org and its projects, and their
 *     project-scope group rows (clearOrgScopedGrants), so re-adding them
 *     later starts from the role chosen then, not the old one;
 *   - their project memberships in the org's projects;
 *   - their Banter channel memberships in the org's channels;
 *   - their API keys pinned to the org;
 *   - the sessions that were acting in the org. When the user has no
 *     membership left anywhere, all of their sessions end, since none of
 *     them has an org to act in.
 * When users.org_id (the home org) pointed at this org and the user still
 * belongs to another org, it moves to that org, which also becomes the
 * default membership if the removed one was the default.
 *
 * Every org-membership removal path (org admin removal, SuperUser
 * removal, guest removal) goes through here. Run inside the caller's
 * transaction so the deletes land together; call
 * invalidatePermissionsForUser after it commits.
 *
 * Returns the deleted membership row, or null when there was none (in
 * which case nothing else is touched).
 */
export async function revokeOrgMembership(
  userId: string,
  orgId: string,
  tx: DbLike,
): Promise<typeof organizationMemberships.$inferSelect | null> {
  const [deleted] = await tx
    .delete(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.user_id, userId),
        eq(organizationMemberships.org_id, orgId),
      ),
    )
    .returning();
  if (!deleted) return null;

  await clearOrgScopedGrants(orgId, userId, tx);
  await clearUserOrgRole(userId, orgId, tx);

  await tx
    .delete(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        inArray(
          projectMemberships.project_id,
          tx.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId)),
        ),
      ),
    );

  // Banter channels keep a denormalized member_count; keep it in step.
  await tx.execute(sql`
    WITH removed AS (
      DELETE FROM banter_channel_memberships m
      USING banter_channels c
      WHERE m.channel_id = c.id AND c.org_id = ${orgId} AND m.user_id = ${userId}
      RETURNING m.channel_id
    )
    UPDATE banter_channels
    SET member_count = GREATEST(member_count - 1, 0)
    WHERE id IN (SELECT channel_id FROM removed)
  `);

  await tx.delete(apiKeys).where(and(eq(apiKeys.user_id, userId), eq(apiKeys.org_id, orgId)));
  // The helpdesk agent keys issued for this org stop designating them a
  // helpdesk agent, and stay revoked if they are added back.
  await revokeHelpdeskAgentKeys(tx, { userId, orgId });

  const remaining = await tx
    .select({
      org_id: organizationMemberships.org_id,
      is_default: organizationMemberships.is_default,
      joined_at: organizationMemberships.joined_at,
    })
    .from(organizationMemberships)
    .where(eq(organizationMemberships.user_id, userId));
  if (remaining.length === 0) {
    await tx.delete(sessions).where(eq(sessions.user_id, userId));
    return deleted;
  }

  await tx
    .delete(sessions)
    .where(and(eq(sessions.user_id, userId), eq(sessions.active_org_id, orgId)));

  const next =
    remaining.find((m) => m.is_default) ??
    [...remaining].sort(
      (a, b) => new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime(),
    )[0]!;
  if (!remaining.some((m) => m.is_default)) {
    await tx
      .update(organizationMemberships)
      .set({ is_default: true, version: sql`${organizationMemberships.version} + 1` })
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, next.org_id),
        ),
      );
  }
  await tx
    .update(users)
    .set({ org_id: next.org_id, updated_at: new Date() })
    .where(and(eq(users.id, userId), eq(users.org_id, orgId)));
  return deleted;
}

/**
 * Build a Drizzle subquery that exposes (user_id, org_id, role) for every
 * org-scope group membership. Use this in SELECT statements that need to
 * read role alongside other org-scoped columns:
 *
 *   const omRole = orgRoleSubquery();
 *   db.select({ ..., role: omRole.role })
 *     .from(organizationMemberships)
 *     .leftJoin(omRole, and(
 *       eq(omRole.user_id, organizationMemberships.user_id),
 *       eq(omRole.org_id, organizationMemberships.org_id),
 *     ));
 *
 * Returns a SQL fragment, since Drizzle's typed subquery API is awkward
 * for this pattern. Callers can simply use raw SQL via sql.raw() if they
 * prefer.
 */
export function orgRoleSqlFragment() {
  // Raw SQL helper for places that need role as a derived column.
  return sql<string | null>`(
    SELECT pg.legacy_role
    FROM account_group_memberships agm
    JOIN permission_groups pg ON pg.id = agm.group_id
    WHERE agm.user_id = ${sql.identifier('user_id')}
      AND agm.scope_type = 'org'
      AND agm.scope_id = ${sql.identifier('org_id')}
    LIMIT 1
  )`;
}
