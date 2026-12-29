/**
 * Banter presence sweep: once a minute, broadcast presence.changed for every
 * user whose activity-based status just aged across a threshold (online to
 * idle at 5 minutes, idle to offline at 30), so open clients see the change
 * without polling. Users with a sticky explicit status (dnd, in_call,
 * idle/Away) are skipped: their status did not change.
 *
 * The window is (last sweep, now], shifted back by each threshold, so a late
 * or skipped tick still catches everyone (capped at MAX_WINDOW_MS). The last
 * sweep time lives in Redis, so restarts and multiple workers don't double
 * up or leave a gap. The effective-status rule is shared with banter-api
 * (@bigbluebam/shared banter-presence.ts).
 */

import type { Job } from 'bullmq';
import type Redis from 'ioredis';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import {
  PRESENCE_IDLE_MS,
  PRESENCE_ONLINE_MS,
  STICKY_PRESENCE_STATUSES,
  presenceView,
} from '@bigbluebam/shared';
import { getDb } from '../utils/db.js';

export type BanterPresenceSweepJobData = Record<string, never>;

export const LAST_SWEEP_KEY = 'banter:presence:sweep:last';
const MAX_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_WINDOW_MS = 60 * 1000;

interface CrossingRow {
  user_id: string;
  org_id: string;
  last_seen_at: Date | string | null;
  explicit_status: string | null;
  custom_status_text: string | null;
  custom_status_emoji: string | null;
  in_call_channel_id: string | null;
}

function rowsOf<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  const r = (raw as { rows?: T[] } | null)?.rows;
  return Array.isArray(r) ? r : [];
}

export async function processBanterPresenceSweepJob(
  _job: Job<BanterPresenceSweepJobData> | null,
  redis: Redis,
  logger: Logger,
  now = new Date(),
): Promise<{ published: number }> {
  const db = getDb();
  const lastRaw = await redis.get(LAST_SWEEP_KEY);
  const last = lastRaw ? Number(lastRaw) : now.getTime() - DEFAULT_WINDOW_MS;
  const from = new Date(Math.max(last, now.getTime() - MAX_WINDOW_MS));

  // last_seen_at fell in (from - T, now - T] for T = 5 min or 30 min.
  const rows = rowsOf<CrossingRow>(
    await db.execute(sql`
      SELECT u.id AS user_id, om.org_id, u.last_seen_at,
             p.status AS explicit_status, p.custom_status_text,
             p.custom_status_emoji, p.in_call_channel_id
      FROM users u
      JOIN organization_memberships om ON om.user_id = u.id
      LEFT JOIN banter_user_presence p ON p.user_id = u.id
      WHERE u.is_active = true
        AND (
          (u.last_seen_at >  ${new Date(from.getTime() - PRESENCE_ONLINE_MS).toISOString()}::timestamptz
           AND u.last_seen_at <= ${new Date(now.getTime() - PRESENCE_ONLINE_MS).toISOString()}::timestamptz)
          OR
          (u.last_seen_at >  ${new Date(from.getTime() - PRESENCE_IDLE_MS).toISOString()}::timestamptz
           AND u.last_seen_at <= ${new Date(now.getTime() - PRESENCE_IDLE_MS).toISOString()}::timestamptz)
        )
        AND (p.status IS NULL OR p.status NOT IN (${sql.join(
          STICKY_PRESENCE_STATUSES.map((s) => sql`${s}`),
          sql`, `,
        )}))
    `),
  );

  let published = 0;
  for (const r of rows) {
    const view = presenceView(r, now);
    try {
      await redis.publish(
        'banter:events',
        JSON.stringify({
          room: `banter:org:${r.org_id}`,
          event: { type: 'presence.changed', data: view, timestamp: now.toISOString() },
        }),
      );
      published++;
    } catch (err) {
      logger.warn({ err, userId: r.user_id }, 'banter-presence-sweep: publish failed');
    }
  }
  await redis.set(LAST_SWEEP_KEY, String(now.getTime()));
  if (published > 0) logger.debug({ published }, 'banter-presence-sweep: published transitions');
  return { published };
}
