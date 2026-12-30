import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  users,
  organizationMemberships,
  accountGroupMemberships,
  permissionGroups,
} from '../db/schema/index.js';

/**
 * A user's current standing in an org, for work that runs without a request
 * on the user's behalf (an iCal feed served by token, a scheduled calendar
 * sync). The role comes from the same membership and permission-group rows
 * the auth plugin reads, with the same default ('member' when no group
 * carries a legacy role), so the role checks here agree with requireOrgRole.
 */
export interface MemberStanding {
  role: string;
  is_superuser: boolean;
}

/**
 * The user's standing in the org, or null when the user is inactive or is
 * not a member of the org. A SuperUser keeps the SuperUser pass that
 * requireOrgRole gives, member or not.
 */
export async function memberStanding(userId: string, orgId: string): Promise<MemberStanding | null> {
  const [row] = await db
    .select({
      is_active: users.is_active,
      is_superuser: users.is_superuser,
      membership_id: organizationMemberships.id,
      role: permissionGroups.legacy_role,
    })
    .from(users)
    .leftJoin(
      organizationMemberships,
      and(eq(organizationMemberships.user_id, users.id), eq(organizationMemberships.org_id, orgId)),
    )
    .leftJoin(
      accountGroupMemberships,
      and(
        eq(accountGroupMemberships.user_id, users.id),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, orgId),
      ),
    )
    .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(eq(users.id, userId))
    .limit(1);

  if (!row || row.is_active === false) return null;
  if (row.is_superuser === true) return { role: row.role ?? 'member', is_superuser: true };
  if (!row.membership_id) return null;
  return { role: row.role ?? 'member', is_superuser: false };
}
