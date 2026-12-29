/**
 * Org membership for Bureau's user-to-user frames.
 *
 * Rings, force-invites and Brings all publish to the recipient's
 * `user:{id}` Redis channel, and those channels are global, not
 * org-namespaced. So every sender-chosen recipient id must first be
 * checked against the sender's org: an active user whose home org
 * (users.org_id) is that org, or who holds an organization_memberships
 * row for it (multi-org users).
 *
 * This module is the single implementation of that rule for bureau-api.
 */

import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { organizationMemberships, users } from '../db/schema/index.js';

// Same shape z.string().uuid() accepts. users.id is a uuid column, so any
// other string would make Postgres reject the whole query.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Return the subset of `userIds` that are active members of `orgId`,
 * in the order given, without duplicates. Unknown, inactive, other-org
 * and non-UUID ids are dropped silently, so a caller cannot use the
 * result to learn whether an id exists elsewhere.
 */
export async function filterActiveOrgMembers(
  orgId: string,
  userIds: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(userIds)].filter((id) => UUID_RE.test(id));
  if (unique.length === 0) return [];

  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        inArray(users.id, unique),
        eq(users.is_active, true),
        or(
          eq(users.org_id, orgId),
          sql`exists (select 1 from ${organizationMemberships} where ${organizationMemberships.user_id} = ${users.id} and ${organizationMemberships.org_id} = ${orgId})`,
        ),
      ),
    );

  const members = new Set(rows.map((r) => r.id));
  return unique.filter((id) => members.has(id));
}

/** True when `userId` is an active member of `orgId` (see filterActiveOrgMembers). */
export async function isActiveOrgMember(orgId: string, userId: string): Promise<boolean> {
  const members = await filterActiveOrgMembers(orgId, [userId]);
  return members.length === 1;
}
