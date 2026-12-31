import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index.js';
import {
  accountGroupMemberships,
  banterChannelMemberships,
  banterChannels,
  permissionGroups,
  users,
} from '../db/schema/index.js';
import { getBanterSettingsCached } from '../services/settings-cache.js';
import { orgMemberCondition } from '@bigbluebam/db-stubs';
import { membershipOrgRole } from '@bigbluebam/shared';

// ---------------------------------------------------------------------------
// The Banter guest rule, in one place.
//
// A guest (org role 'guest', invited to specific projects and channels) is
// not a full org member:
//
//   * Channels. Members of the org may read and post in any public channel
//     without joining. A guest may only use the channels they are an explicit
//     member of (seeded from their invitation's channel_ids, or added by a
//     channel admin). The org can widen this to every public channel with
//     banter_settings.allow_guest_access (default false).
//   * Joining. A guest cannot self-join a public channel unless
//     allow_guest_access is on.
//   * Direct messages. A guest may only start a DM or group DM with people
//     they already share a (non-DM) channel with as explicit members, or add
//     anyone else to a conversation. Anyone else may still DM the guest. This
//     covers the interactive DM routes and the internal DM relay Bureau uses
//     for leave-a-note (services/internal-dm.ts).
//   * Creating channels. A guest cannot create channels, and the "first
//     channel in an empty org" fan-outs never add guests
//     (listActiveNonGuestOrgMemberIds).
//
// Every Banter path that would otherwise treat public channels as
// org-readable asks canUsePublicChannelsWithoutMembership() first; the
// platform can_access preflight (apps/api visibility.service.ts) applies the
// same rule for the Feed and agents.
// ---------------------------------------------------------------------------

export interface BanterCaller {
  id: string;
  org_id: string;
  role: string;
  is_superuser: boolean;
}

export function isGuestCaller(user: BanterCaller): boolean {
  return !user.is_superuser && user.role === 'guest';
}

/**
 * SQL predicate: the user in `userIdExpr` holds the guest role in `orgId`.
 * Same source and rule as the auth plugin's role resolution
 * (membershipOrgRole in @bigbluebam/shared): an org-scope group row whose
 * group is the built-in Guest group, or no org-scope group row at all. A
 * custom group (no built-in role) counts as member, so it is not a guest.
 */
export function guestInOrgSql(userIdExpr: SQL, orgId: string): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM account_group_memberships agm
      JOIN permission_groups pg ON pg.id = agm.group_id
     WHERE agm.user_id = ${userIdExpr}
       AND agm.scope_type = 'org'
       AND agm.scope_id = ${orgId}
       AND (pg.legacy_role IS NULL OR pg.legacy_role <> 'guest')
  )`;
}

/**
 * True when `userId` holds the guest role in `orgId`, by membershipOrgRole:
 * the built-in Guest group, or no org-scope group row at all. For
 * server-to-server paths that act for a user without a request.user (the
 * internal DM relay).
 */
export async function isUserGuestInOrg(userId: string, orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ role: permissionGroups.legacy_role })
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
  return membershipOrgRole(row !== undefined, row?.role) === 'guest';
}

type Selector = Pick<typeof db, 'select'>;

/**
 * Active members of the org, guests left out, other than `excludeUserId`.
 * Used by every "first channel in an empty org" fan-out so a guest is never
 * added to a channel they were not invited to. Pass a transaction as
 * `executor` to read inside it.
 */
export async function listActiveNonGuestOrgMemberIds(
  orgId: string,
  excludeUserId: string,
  executor: Selector = db,
): Promise<string[]> {
  const rows = await executor
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        // A member of the org by membership; users.org_id is only the home org.
        orgMemberCondition(users.id, orgId),
        eq(users.is_active, true),
        ne(users.id, excludeUserId),
        sql`NOT ${guestInOrgSql(sql`${users.id}`, orgId)}`,
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * True when the caller may read and post in public channels they have not
 * joined (and see them in browse / search / the Feed). Always true for
 * non-guests; for guests only when the org enables allow_guest_access.
 */
export async function canUsePublicChannelsWithoutMembership(user: BanterCaller): Promise<boolean> {
  if (!isGuestCaller(user)) return true;
  const settings = await getBanterSettingsCached(user.org_id);
  return settings?.allow_guest_access === true;
}

/**
 * True when the caller may see a channel's metadata (detail, by-name
 * resolver). Public channels: anyone who may use public channels without
 * joining. Everything else (private, DM, group DM), and public channels for
 * guests: explicit membership. SuperUsers see everything.
 */
export async function callerMaySeeChannel(
  user: BanterCaller,
  channel: { id: string; type: string },
): Promise<boolean> {
  if (user.is_superuser) return true;
  if (channel.type === 'public' && (await canUsePublicChannelsWithoutMembership(user))) {
    return true;
  }
  const [membership] = await db
    .select({ id: banterChannelMemberships.id })
    .from(banterChannelMemberships)
    .where(
      and(
        eq(banterChannelMemberships.channel_id, channel.id),
        eq(banterChannelMemberships.user_id, user.id),
      ),
    )
    .limit(1);
  return !!membership;
}

/**
 * True when the caller may start a DM or group DM with every user in
 * `targetIds`. Non-guests: always (other DM policy still applies). Guests:
 * only with users who are explicit members of at least one non-archived
 * public or private channel in this org that the guest is also an explicit
 * member of.
 */
export async function guestMayStartConversationWith(
  user: BanterCaller,
  targetIds: string[],
): Promise<boolean> {
  if (!isGuestCaller(user)) return true;
  const targets = [...new Set(targetIds.filter((id) => id !== user.id))];
  if (targets.length === 0) return true;

  const mine = alias(banterChannelMemberships, 'guest_mine');
  const theirs = alias(banterChannelMemberships, 'guest_theirs');
  const rows = await db
    .selectDistinct({ user_id: theirs.user_id })
    .from(mine)
    .innerJoin(banterChannels, eq(banterChannels.id, mine.channel_id))
    .innerJoin(theirs, eq(theirs.channel_id, mine.channel_id))
    .where(
      and(
        eq(mine.user_id, user.id),
        eq(banterChannels.org_id, user.org_id),
        eq(banterChannels.is_archived, false),
        inArray(banterChannels.type, ['public', 'private']),
        ne(theirs.user_id, user.id),
        inArray(theirs.user_id, targets),
      ),
    );

  const shared = new Set(rows.map((r) => r.user_id));
  return targets.every((id) => shared.has(id));
}
