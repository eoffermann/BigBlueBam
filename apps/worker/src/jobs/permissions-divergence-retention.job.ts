/**
 * Permissions divergence-log retention -- daily job.
 *
 * permissions_divergence_log gets one row per permission-gated request
 * while enforcement runs in 'warn' mode (and one per satellite or MCP
 * check), so it grows without bound unless pruned. This job deletes rows
 * older than the retention window (default 14 days, override with
 * PERMISSIONS_DIVERGENCE_RETENTION_DAYS or job.data.retention_days).
 *
 * Deletes in batches so a large backlog never holds one long-running
 * statement, and stops after MAX_BATCHES per run; the next run continues.
 *
 * Runs daily at 03:45 UTC (offset from the other daily cleanup jobs).
 */

import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { getDb } from '../utils/db.js';

export const PERMISSIONS_DIVERGENCE_RETENTION_QUEUE = 'permissions-divergence-retention';
export const DEFAULT_RETENTION_DAYS = 14;
export const BATCH_SIZE = 5_000;
export const MAX_BATCHES = 200;

export interface PermissionsDivergenceRetentionJobData {
  /** Override retention days for this run. */
  retention_days?: number;
}

export interface PermissionsDivergenceRetentionResult {
  deleted: number;
  batches: number;
  cutoff: string;
  retention_days: number;
  complete: boolean;
}

function effectiveRetentionDays(job: Job<PermissionsDivergenceRetentionJobData>, logger: Logger): number {
  const raw =
    job.data?.retention_days ??
    parseInt(process.env.PERMISSIONS_DIVERGENCE_RETENTION_DAYS ?? String(DEFAULT_RETENTION_DAYS), 10);
  if (typeof raw !== 'number' || isNaN(raw) || raw < 1) {
    logger.warn(
      { retentionDays: raw },
      `permissions-divergence-retention: invalid retention days, defaulting to ${DEFAULT_RETENTION_DAYS}`,
    );
    return DEFAULT_RETENTION_DAYS;
  }
  return raw;
}

export async function processPermissionsDivergenceRetentionJob(
  job: Job<PermissionsDivergenceRetentionJobData>,
  logger: Logger,
): Promise<PermissionsDivergenceRetentionResult> {
  const db = getDb();
  const retentionDays = effectiveRetentionDays(job, logger);
  const startedAt = Date.now();
  // ISO string, not a Date: postgres-js rejects Date bind parameters.
  const cutoffIso = new Date(startedAt - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  logger.info(
    { retentionDays, cutoff: cutoffIso, batchSize: BATCH_SIZE },
    'permissions-divergence-retention: starting',
  );

  let deleted = 0;
  let batches = 0;
  let complete = false;
  while (batches < MAX_BATCHES) {
    const rows: unknown[] = await db.execute(sql`
      DELETE FROM permissions_divergence_log
      WHERE id IN (
        SELECT id FROM permissions_divergence_log
        WHERE ts < ${cutoffIso}
        LIMIT ${BATCH_SIZE}
      )
      RETURNING id
    `);
    const n = Array.isArray(rows) ? rows.length : 0;
    deleted += n;
    batches += 1;
    if (n < BATCH_SIZE) {
      complete = true;
      break;
    }
    if (batches % 10 === 0) {
      logger.info(
        { deleted, batches, elapsedMs: Date.now() - startedAt },
        'permissions-divergence-retention: still deleting',
      );
    }
  }

  logger.info(
    { deleted, batches, complete, retentionDays, cutoff: cutoffIso, elapsedMs: Date.now() - startedAt },
    complete
      ? 'permissions-divergence-retention: completed'
      : 'permissions-divergence-retention: batch limit reached; the next run continues',
  );

  return { deleted, batches, cutoff: cutoffIso, retention_days: retentionDays, complete };
}
