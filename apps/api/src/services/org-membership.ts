/**
 * The one rule for "is this user a member of this org".
 *
 * A user belongs to an org when they hold an organization_memberships row
 * for it. users.org_id is only the user's home (default) org: an account
 * that signed up on its own and was later invited into a team keeps its
 * personal org there, and a member removed from their home org may still
 * carry it. So users.org_id must never be read as membership, in either
 * direction.
 *
 * Every authorization check that asks whether some user (a DM target, an
 * assignee, an asker, an audited agent) belongs to an org goes through
 * this module.
 */
import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import { db as defaultDb } from '../db/index.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DbLike = typeof defaultDb | PgTransaction<any, any, any>;

/** True when `userId` holds a membership in `orgId`. */
export async function isOrgMember(
  userId: string,
  orgId: string,
  dbInstance: DbLike = defaultDb,
): Promise<boolean> {
  if (!userId || !orgId) return false;
  const rows = await dbInstance
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .where(
      and(eq(organizationMemberships.user_id, userId), eq(organizationMemberships.org_id, orgId)),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * SQL predicate for use inside a WHERE clause: the user in `userIdColumn`
 * holds a membership in `orgId`. Use this in place of
 * `eq(users.org_id, orgId)` when listing an org's people.
 */
export function orgMemberCondition(userIdColumn: AnyColumn | SQL, orgId: string): SQL {
  return sql`exists (select 1 from organization_memberships om_member where om_member.user_id = ${userIdColumn} and om_member.org_id = ${orgId})`;
}
