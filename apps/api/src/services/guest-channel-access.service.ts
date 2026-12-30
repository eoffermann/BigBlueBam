/**
 * Guest Banter channel access.
 *
 * Banter gives a guest no implicit access to public channels: a guest only
 * uses the channels they are an explicit member of (see
 * apps/banter-api/src/lib/guest-access.ts). Those memberships come from the
 * guest invitation's channel_ids, applied here when the invitation is
 * accepted and again whenever an admin changes the guest's scope.
 *
 * Only non-archived public/private channels in the guest's org are used;
 * unknown, archived, DM and other-org ids in channel_ids are ignored.
 */

import { sql } from 'drizzle-orm';
import type { db } from '../db/index.js';

type Executor = Pick<typeof db, 'execute'>;

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown[] } | null)?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

export async function syncGuestChannelMemberships(
  executor: Executor,
  guestUserId: string,
  orgId: string,
  channelIds: readonly string[],
  opts: { replace: boolean },
): Promise<void> {
  const wanted = [...new Set(channelIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const touched = new Set<string>();

  if (opts.replace) {
    // Drop the guest's memberships in this org's public/private channels
    // that are no longer in scope. DMs and group DMs are left alone.
    const removed = await executor.execute(sql`
      DELETE FROM banter_channel_memberships m
       USING banter_channels c
       WHERE m.channel_id = c.id
         AND m.user_id = ${guestUserId}
         AND c.org_id = ${orgId}
         AND c.type IN ('public', 'private')
         AND NOT (c.id::text = ANY(${sql.param(wanted)}::text[]))
      RETURNING m.channel_id::text AS channel_id
    `);
    for (const row of rowsOf(removed)) {
      if (typeof row.channel_id === 'string') touched.add(row.channel_id);
    }
  }

  if (wanted.length > 0) {
    const added = await executor.execute(sql`
      INSERT INTO banter_channel_memberships (channel_id, user_id, role)
      SELECT c.id, ${guestUserId}, 'member'
        FROM banter_channels c
       WHERE c.org_id = ${orgId}
         AND c.is_archived = false
         AND c.type IN ('public', 'private')
         AND c.id::text = ANY(${sql.param(wanted)}::text[])
      ON CONFLICT (channel_id, user_id) DO NOTHING
      RETURNING channel_id::text AS channel_id
    `);
    for (const row of rowsOf(added)) {
      if (typeof row.channel_id === 'string') touched.add(row.channel_id);
    }
  }

  if (touched.size === 0) return;

  // Keep member_count authoritative for every channel that changed.
  await executor.execute(sql`
    UPDATE banter_channels c
       SET member_count = (
         SELECT COUNT(*)::int FROM banter_channel_memberships m WHERE m.channel_id = c.id
       )
     WHERE c.org_id = ${orgId}
       AND c.id::text = ANY(${sql.param([...touched])}::text[])
  `);
}

/**
 * One-time catch-up for guests who accepted an invitation before acceptance
 * added their Banter channel memberships. For every user who still holds the
 * guest role in an org, takes their most recent accepted, unrevoked
 * invitation to that org and adds its channel_ids (never removes anything,
 * so channels an admin added since are kept). Safe to run more than once.
 *
 * Run with: node dist/cli.js backfill-guest-channels
 */
export async function backfillAcceptedGuestChannelMemberships(
  executor: Executor,
  log: (line: string) => void = () => {},
): Promise<{ guests: number }> {
  const result = await executor.execute(sql`
    SELECT DISTINCT ON (gi.org_id, u.id)
           gi.org_id::text AS org_id,
           u.id::text AS user_id,
           gi.channel_ids AS channel_ids
      FROM guest_invitations gi
      JOIN users u ON lower(u.email) = lower(gi.email)
     WHERE gi.accepted_at IS NOT NULL
       AND gi.revoked_at IS NULL
       AND gi.channel_ids IS NOT NULL
       AND cardinality(gi.channel_ids) > 0
       AND EXISTS (
         SELECT 1 FROM account_group_memberships agm
           JOIN permission_groups pg ON pg.id = agm.group_id
          WHERE agm.user_id = u.id
            AND agm.scope_type = 'org'
            AND agm.scope_id = gi.org_id
            AND pg.legacy_role = 'guest'
       )
     ORDER BY gi.org_id, u.id, gi.accepted_at DESC
  `);

  let guests = 0;
  for (const row of rowsOf(result)) {
    const orgId = row.org_id;
    const userId = row.user_id;
    const channelIds = row.channel_ids;
    if (typeof orgId !== 'string' || typeof userId !== 'string' || !Array.isArray(channelIds)) {
      continue;
    }
    log(`  guest ${userId} in org ${orgId}: ${channelIds.length} invited channel(s)`);
    await syncGuestChannelMemberships(executor, userId, orgId, channelIds as string[], {
      replace: false,
    });
    guests++;
  }
  return { guests };
}
