import { eq, inArray, sql } from 'drizzle-orm';
import {
  BANTER_PRESENCE_STATUSES,
  type BanterPresenceStatus,
  PRESENCE_ACTIVITY_BUMP_MS,
  PRESENCE_ONLINE_MS,
  type PresenceView,
  isStickyPresence,
  presenceView,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import {
  banterChannelMemberships,
  banterUserPresence,
  organizationMemberships,
  users,
} from '../db/schema/index.js';
import { broadcastToOrg } from './realtime.js';

/**
 * Banter presence. The effective status rule lives in @bigbluebam/shared
 * (banter-presence.ts): sticky explicit statuses (dnd, in_call, idle/Away)
 * win; otherwise activity (users.last_seen_at) decides. banter_user_presence
 * holds the explicit status and the custom status; users.last_seen_at holds
 * activity, bumped by every authenticated Banter request and socket.
 */

export type { BanterPresenceStatus };
export const PRESENCE_STATUSES = BANTER_PRESENCE_STATUSES;

export interface ExplicitPresenceInput {
  status?: BanterPresenceStatus;
  in_call_channel_id?: string | null;
  custom_status_text?: string | null;
  custom_status_emoji?: string | null;
}

// ── Activity ────────────────────────────────────────────────────────

const lastBumpByUser = new Map<string, number>();

/** Test hook: forget the per-instance bump throttle. */
export function resetActivityThrottle(): void {
  lastBumpByUser.clear();
}

/**
 * Record activity for a user: bump users.last_seen_at at most every
 * PRESENCE_ACTIVITY_BUMP_MS (per instance, and again in SQL across
 * instances). When the bump brings the user back from idle/offline, broadcast
 * presence.changed (a sticky explicit status simply shows unchanged). Never
 * throws.
 */
export async function touchActivity(userId: string, now = new Date()): Promise<void> {
  const last = lastBumpByUser.get(userId) ?? 0;
  if (now.getTime() - last < PRESENCE_ACTIVITY_BUMP_MS) return;
  lastBumpByUser.set(userId, now.getTime());
  if (lastBumpByUser.size > 50_000) lastBumpByUser.clear();
  try {
    const bumpBefore = new Date(now.getTime() - PRESENCE_ACTIVITY_BUMP_MS);
    // Returns the PREVIOUS last_seen_at only when the row was updated.
    const rows = (await db.execute(sql`
      WITH prev AS (SELECT id, last_seen_at FROM users WHERE id = ${userId})
      UPDATE users u SET last_seen_at = ${now.toISOString()}::timestamptz
      FROM prev
      WHERE u.id = prev.id AND (prev.last_seen_at IS NULL OR prev.last_seen_at < ${bumpBefore.toISOString()}::timestamptz)
      RETURNING prev.last_seen_at AS previous
    `)) as unknown as { previous: Date | string | null }[];
    const updated = rows[0];
    if (!updated) return;
    const wasActive =
      updated.previous !== null &&
      now.getTime() - new Date(updated.previous).getTime() < PRESENCE_ONLINE_MS;
    if (!wasActive) await publishPresence(userId, now);
  } catch {
    // Presence is best-effort.
  }
}

// ── Reads ───────────────────────────────────────────────────────────

/** Effective presence for many users at once (users without a row: activity only). */
export async function getPresenceViews(
  userIds: string[],
  now = new Date(),
): Promise<Map<string, PresenceView>> {
  const out = new Map<string, PresenceView>();
  if (userIds.length === 0) return out;
  const rows = await db
    .select({
      user_id: users.id,
      last_seen_at: users.last_seen_at,
      explicit_status: banterUserPresence.status,
      custom_status_text: banterUserPresence.custom_status_text,
      custom_status_emoji: banterUserPresence.custom_status_emoji,
      in_call_channel_id: banterUserPresence.in_call_channel_id,
    })
    .from(users)
    .leftJoin(banterUserPresence, eq(banterUserPresence.user_id, users.id))
    .where(inArray(users.id, userIds));
  for (const r of rows) out.set(r.user_id, presenceView(r, now));
  return out;
}

export async function getPresenceView(userId: string, now = new Date()): Promise<PresenceView> {
  const view = (await getPresenceViews([userId], now)).get(userId);
  return (
    view ?? {
      user_id: userId,
      status: 'offline',
      custom_status_text: null,
      custom_status_emoji: null,
      in_call_channel_id: null,
      last_seen_at: null,
    }
  );
}

/** Members of a channel whose effective status is not offline. */
export async function listChannelPresence(channelId: string, now = new Date()): Promise<PresenceView[]> {
  const members = await db
    .select({ user_id: banterChannelMemberships.user_id })
    .from(banterChannelMemberships)
    .where(eq(banterChannelMemberships.channel_id, channelId));
  const views = await getPresenceViews(
    members.map((m) => m.user_id),
    now,
  );
  return [...views.values()].filter((v) => v.status !== 'offline');
}

/** The subset of userIds who share at least one org with the caller. */
export async function sharingOrgWith(callerId: string, userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = (await db.execute(sql`
    SELECT DISTINCT other.user_id
    FROM organization_memberships mine
    JOIN organization_memberships other ON other.org_id = mine.org_id
    WHERE mine.user_id = ${callerId}
      AND other.user_id IN (${sql.join(
        userIds.map((id) => sql`${id}`),
        sql`, `,
      )})
  `)) as unknown as { user_id: string }[];
  return rows.map((r) => r.user_id);
}

// ── Writes ──────────────────────────────────────────────────────────

/**
 * Set the user's explicit status and/or custom status. Only provided fields
 * change. 'online' and 'offline' clear a sticky status (activity decides
 * again). Returns the effective view and broadcasts it.
 */
export async function setExplicitPresence(
  userId: string,
  input: ExplicitPresenceInput,
  now = new Date(),
): Promise<PresenceView> {
  const updateSet: Record<string, unknown> = { updated_at: now };
  if (input.status !== undefined) {
    updateSet.status = input.status;
    updateSet.in_call_channel_id =
      input.status === 'in_call' ? (input.in_call_channel_id ?? null) : null;
  }
  if (input.custom_status_text !== undefined) updateSet.custom_status_text = input.custom_status_text;
  if (input.custom_status_emoji !== undefined) updateSet.custom_status_emoji = input.custom_status_emoji;

  await db
    .insert(banterUserPresence)
    .values({
      user_id: userId,
      status: input.status ?? 'online',
      in_call_channel_id: input.status === 'in_call' ? (input.in_call_channel_id ?? null) : null,
      custom_status_text: input.custom_status_text ?? null,
      custom_status_emoji: input.custom_status_emoji ?? null,
      updated_at: now,
      last_activity_at: now,
    })
    .onConflictDoUpdate({ target: banterUserPresence.user_id, set: updateSet });

  // Choosing Active is activity too: it records the user as present now.
  if (input.status === 'online') await touchActivity(userId, now);
  return publishPresence(userId, now);
}

/** LiveKit participant-join: in a call in this channel. */
export function enterCall(userId: string, channelId: string): Promise<PresenceView> {
  return setExplicitPresence(userId, { status: 'in_call', in_call_channel_id: channelId });
}

/** LiveKit participant-leave: back to activity-based presence. */
export function leaveCall(userId: string): Promise<PresenceView> {
  return setExplicitPresence(userId, { status: 'online' });
}

// ── Broadcast ───────────────────────────────────────────────────────

async function userOrgIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .where(eq(organizationMemberships.user_id, userId));
  if (rows.length > 0) return rows.map((r) => r.org_id);
  const [u] = await db.select({ org_id: users.org_id }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.org_id ? [u.org_id] : [];
}

export function presenceChangedEvent(view: PresenceView, now = new Date()) {
  return {
    type: 'presence.changed',
    data: { ...view } as Record<string, unknown>,
    timestamp: now.toISOString(),
  };
}

/** Load the user's effective presence and broadcast it to every org they belong to. */
export async function publishPresence(userId: string, now = new Date()): Promise<PresenceView> {
  const view = await getPresenceView(userId, now);
  for (const orgId of await userOrgIds(userId)) {
    broadcastToOrg(orgId, presenceChangedEvent(view, now));
  }
  return view;
}

export { isStickyPresence };
