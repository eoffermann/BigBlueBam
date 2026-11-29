/**
 * The api's one writer for the system_errors table (#487).
 *
 * Three paths put rows in system_errors from apps/api:
 *
 *   - the shared @bigbluebam/logging error handler's `recordError` hook
 *     (recordSystemError below, wired in server.ts) for the api's own 5xxs;
 *   - POST /internal/system-errors/record, which every satellite reaches over
 *     HTTP through httpSystemErrorRecorder;
 *   - POST /internal/system-errors/record-browser, the frontend
 *     SystemErrorReporter.
 *
 * All three go through writeSystemError, which owns the column list and the
 * column widths (migration 0181_system_errors.sql). Every text column is
 * clipped here, so a long code, route or request id can never make the insert
 * fail and lose the row that should have reported the outage (the worker bug
 * #483 found). scripts/lib/system-errors-single-source.test.mjs fails on any
 * other insert under apps/api/src.
 *
 * What happens when the insert itself fails is the caller's choice and has no
 * default: `{ policy: 'swallow' }` drops it silently (the error-handler hook,
 * which must never compound the failure it is reporting), `{ policy: 'log' }`
 * writes one warn line (the internal routes). Neither ever throws.
 */

import { db } from '../db/index.js';
import { systemErrors } from '../db/schema/system-errors.js';
import type { ErrorRecorderContext } from '@bigbluebam/logging';

/** Column widths from migration 0181. `message` and `stack` are text; these
 *  caps keep a noisy error from bloating the table. */
export const SYSTEM_ERROR_LIMITS = {
  service: 40,
  request_id: 80,
  method: 10,
  route: 255,
  error_code: 80,
  message: 4000,
  stack: 16000,
} as const;

const NO_MESSAGE = '(no message)';

function clip(s: string | null | undefined, n: number): string | null {
  if (!s) return null;
  return s.length > n ? s.slice(0, n) : s;
}

export interface SystemErrorRow {
  service: string;
  request_id?: string | null;
  user_id?: string | null;
  org_id?: string | null;
  method?: string | null;
  route?: string | null;
  status_code?: number | null;
  error_code?: string | null;
  message: string;
  stack?: string | null;
  payload?: Record<string, unknown>;
}

/** Minimal logger shape: a Fastify request.log or the app logger both fit. */
export interface SystemErrorLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** What to do when the insert fails. Required: every caller decides. */
export type OnInsertError =
  | { policy: 'swallow' }
  | { policy: 'log'; log: SystemErrorLogger; message: string };

/** The row exactly as it is inserted, with every text column clipped. */
export function clipSystemErrorRow(row: SystemErrorRow) {
  return {
    service: row.service.slice(0, SYSTEM_ERROR_LIMITS.service),
    request_id: clip(row.request_id, SYSTEM_ERROR_LIMITS.request_id),
    user_id: row.user_id ?? null,
    org_id: row.org_id ?? null,
    method: clip(row.method, SYSTEM_ERROR_LIMITS.method),
    route: clip(row.route, SYSTEM_ERROR_LIMITS.route),
    status_code: row.status_code ?? null,
    error_code: clip(row.error_code, SYSTEM_ERROR_LIMITS.error_code),
    message: clip(row.message, SYSTEM_ERROR_LIMITS.message) ?? NO_MESSAGE,
    stack: clip(row.stack, SYSTEM_ERROR_LIMITS.stack),
    payload: row.payload ?? {},
  };
}

/**
 * Insert one row into system_errors. Best-effort: never throws. On an insert
 * failure the caller's `onInsertError` policy decides between a warn line and
 * silence.
 */
export async function writeSystemError(row: SystemErrorRow, onInsertError: OnInsertError): Promise<void> {
  try {
    await db.insert(systemErrors).values(clipSystemErrorRow(row));
  } catch (err) {
    if (onInsertError.policy === 'log') {
      try {
        onInsertError.log.warn({ err }, onInsertError.message);
      } catch {
        /* a logger that throws must not escape a best-effort recorder */
      }
    }
  }
}

/**
 * The `recordError` hook for the api's own error handler (server.ts). Swallows
 * every failure: logging must never crash a request that was already failing.
 */
export async function recordSystemError(err: Error, ctx: ErrorRecorderContext): Promise<void> {
  try {
    const code = (err as unknown as { code?: unknown }).code;
    await writeSystemError(
      {
        service: ctx.service,
        request_id: ctx.request_id,
        user_id: ctx.user_id ?? null,
        org_id: ctx.org_id ?? null,
        method: ctx.method ?? null,
        route: ctx.route ?? null,
        status_code: ctx.status_code,
        error_code: code != null ? String(code) : null,
        message: err.message || NO_MESSAGE,
        stack: err.stack ?? null,
        payload: { internal_error_id: ctx.internal_error_id, name: err.name },
      },
      { policy: 'swallow' },
    );
  } catch {
    /* swallow */
  }
}
