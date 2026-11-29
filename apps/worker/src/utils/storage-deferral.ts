/**
 * Bounded deferral for sweeps that leave a row pending when storage fails (#482).
 *
 * Since #469 an outage is not a verdict: bin-av-scan and blank-file-process leave the row pending
 * for a later sweep. Unbounded, that hid a misconfigured worker forever and let a handful of
 * objects that never read (a 403 prefix policy, a key the client rejects) sit at the head of an
 * oldest-first pick and starve every newer upload. Each deferral now counts on the row and pushes
 * its next attempt out on a backoff; sweeps pick rows whose time has come, fewest deferrals first;
 * and at STORAGE_DEFER_CAP the row gets its terminal verdict with a system_errors row.
 */

import { sql } from 'drizzle-orm';
import type { getDb } from './db.js';

/** Failed reads before a row gets its terminal verdict: 11 deferrals waiting 1, 2, 4, 8, 16, 32
 *  minutes and then an hour each, so storage must stay unreadable for about 6 hours. */
export const STORAGE_DEFER_CAP = 12;
/** Backoff ceiling between attempts on one row. */
const MAX_DEFER_DELAY_MS = 60 * 60_000;
/** One summary system_errors row per sweep and code at most this often, so an outage is visible
 *  on the System Console without a row every minute. */
export const SWEEP_ERROR_THROTTLE_MS = 60 * 60_000;

export type DeferralOutcome =
  | { kind: 'defer'; attempts: number; nextAttemptAt: Date }
  | { kind: 'exhausted'; attempts: number };

/**
 * What happens to a row whose storage read failed, given the deferrals it already has: wait
 * 1, 2, 4, ... minutes (at most an hour) before the next try, or give up at the cap.
 */
export function storageDeferral(previousAttempts: number, now: Date = new Date()): DeferralOutcome {
  const attempts = Math.max(0, Math.floor(previousAttempts)) + 1;
  if (attempts >= STORAGE_DEFER_CAP) return { kind: 'exhausted', attempts };
  const delay = Math.min(MAX_DEFER_DELAY_MS, 60_000 * 2 ** (attempts - 1));
  return { kind: 'defer', attempts, nextAttemptAt: new Date(now.getTime() + delay) };
}

/**
 * A system_errors row for a sweep. Sweep-level rows (storage not configured, rows deferred) are
 * written at most once per SWEEP_ERROR_THROTTLE_MS for the same route and code; a per-row
 * verdict passes `throttle: false` and is always written. Best-effort; never throws.
 */
export async function recordSweepError(
  db: ReturnType<typeof getDb>,
  opts: { route: string; errorCode: string; message: string; payload?: Record<string, unknown>; throttle?: boolean },
): Promise<void> {
  try {
    const since = new Date(Date.now() - SWEEP_ERROR_THROTTLE_MS).toISOString();
    const throttle =
      opts.throttle === false
        ? sql``
        : sql`WHERE NOT EXISTS (
            SELECT 1 FROM system_errors
             WHERE service = 'worker' AND route = ${opts.route} AND error_code = ${opts.errorCode}
               AND created_at > ${since}::timestamptz
          )`;
    await db.execute(sql`
      INSERT INTO system_errors (
        service, request_id, method, route, status_code,
        error_code, message, stack, payload
      )
      SELECT
        'worker', NULL, NULL, ${opts.route}, NULL,
        ${opts.errorCode}, ${opts.message.slice(0, 4000)}, NULL,
        ${JSON.stringify(opts.payload ?? {})}::jsonb
      ${throttle}
    `);
  } catch {
    /* swallow: a recorder that throws must not compound the failure it reports */
  }
}
