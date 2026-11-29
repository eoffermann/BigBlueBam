/**
 * The worker's one writer for the system_errors table (#483).
 *
 * Every worker row reaches the SuperUser Console's Log Analysis tab through
 * recordSystemError: the queue 'failed' listeners in worker.ts (through
 * recordWorkerError), per-row verdicts and sweep summaries in the storage
 * sweeps, and the LiveKit drift and TURN certificate crons. The column list
 * and the column widths live here and nowhere else in apps/worker/src;
 * scripts/lib/worker-system-errors-single-source.test.mjs fails on another
 * insert.
 *
 * All writes are best-effort: a recorder that itself throws must never
 * compound a failure that was already in flight.
 */

import { sql } from 'drizzle-orm';
import { getDb } from './db.js';

/** Column widths from migration 0181_system_errors.sql. `message` and
 *  `stack` are text; these caps keep a noisy error from bloating the table. */
export const SYSTEM_ERROR_LIMITS = {
  route: 255,
  errorCode: 80,
  message: 4000,
  stack: 16000,
} as const;

function clip(s: string | null | undefined, n: number): string | null {
  if (!s) return null;
  return s.length > n ? s.slice(0, n) : s;
}

export interface SystemErrorInput {
  /** The job or sweep name the row belongs to, e.g. 'bin-av-scan'. */
  route: string;
  /** Machine code, e.g. 'AV_STORAGE_DEFERRED'. */
  errorCode: string | null;
  /** Short operator-facing summary. */
  message: string;
  stack?: string | null;
  payload?: Record<string, unknown>;
  /**
   * When set, the row is skipped if a worker row with the same route and
   * error code was written within this many milliseconds, so a condition that
   * repeats every sweep shows on the console without a row every minute.
   */
  throttleMs?: number;
  /**
   * Narrows the throttle to rows whose payload has the same value at this key, e.g. 'asset_id',
   * so a per-row condition is throttled per row and not across every row of the sweep (#490).
   * The value is read from `payload`; ignored without `throttleMs`.
   */
  throttleByPayloadKey?: string;
}

type Db = Pick<ReturnType<typeof getDb>, 'execute'>;

/**
 * Insert one worker row into system_errors. Every text column is clipped to
 * its width, so a long code or route can never make the insert fail.
 * Best-effort; never throws.
 */
export async function recordSystemError(db: Db, input: SystemErrorInput): Promise<void> {
  try {
    const route = clip(input.route, SYSTEM_ERROR_LIMITS.route);
    const errorCode = clip(input.errorCode, SYSTEM_ERROR_LIMITS.errorCode);
    const message = clip(input.message, SYSTEM_ERROR_LIMITS.message) ?? '(no message)';
    const stack = clip(input.stack ?? null, SYSTEM_ERROR_LIMITS.stack);
    const payload = JSON.stringify(input.payload ?? {});
    const byKey = input.throttleByPayloadKey;
    const byValue = byKey ? input.payload?.[byKey] : undefined;
    const sameRow =
      byKey && byValue !== undefined && byValue !== null
        ? sql` AND payload->>${byKey} = ${String(byValue)}`
        : sql``;
    const throttle =
      input.throttleMs && input.throttleMs > 0
        ? sql`WHERE NOT EXISTS (
            SELECT 1 FROM system_errors
             WHERE service = 'worker' AND route IS NOT DISTINCT FROM ${route}
               AND error_code IS NOT DISTINCT FROM ${errorCode}
               AND created_at > ${new Date(Date.now() - input.throttleMs).toISOString()}::timestamptz${sameRow}
          )`
        : sql``;
    await db.execute(sql`
      INSERT INTO system_errors (
        service, request_id, method, route, status_code,
        error_code, message, stack, payload
      )
      SELECT
        'worker', NULL, NULL, ${route}, NULL,
        ${errorCode}, ${message}, ${stack}, ${payload}::jsonb
      ${throttle}
    `);
  } catch {
    /* swallow: a recorder that throws must not compound the failure it reports */
  }
}

/**
 * Insert a system_errors row for a worker job failure, from a queue's
 * 'failed' listener. Best-effort, never throws.
 *
 * If the failing job attached job-specific context to the error (e.g.
 * the email job pins the resolved SMTP host/port/secure as
 * `err.smtp_context`), it's included in the payload so the SuperUser
 * Log Analysis tab can show it without re-running the failure.
 */
export async function recordWorkerError(opts: {
  queueName: string;
  jobId: string | number | undefined;
  jobName?: string;
  err: Error;
}): Promise<void> {
  try {
    const errAny = opts.err as Error & {
      code?: string | number;
      smtp_context?: unknown;
      response?: string;
    };
    const payload: Record<string, unknown> = {
      queue: opts.queueName,
      job_id: opts.jobId ?? null,
      job_name: opts.jobName ?? null,
      name: opts.err.name,
    };
    if (errAny.smtp_context) payload.smtp_context = errAny.smtp_context;
    if (errAny.response) payload.server_response = errAny.response;

    await recordSystemError(getDb(), {
      route: `${opts.queueName}/${opts.jobName ?? 'job'}`,
      errorCode: errAny.code != null ? String(errAny.code) : null,
      message: opts.err.message || '(no message)',
      stack: opts.err.stack ?? null,
      payload,
    });
  } catch {
    /* swallow */
  }
}
