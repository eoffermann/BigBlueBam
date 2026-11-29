/**
 * Basis snapshot retention sweep (Basis design spec section 6), two-tier,
 * modeled on blip-retention-sweep.
 *
 * basis_metric_snapshots is a SINGLE set of monthly partitions shared across all
 * orgs, so a partition DROP is global. Therefore:
 *   1. Coarse tier: drop a whole month partition only when its upper bound is
 *      past the PLATFORM-WIDE MAX retention across all orgs, and skip the coarse
 *      tier entirely if ANY org is unbounded (snapshot_max_age_days IS NULL).
 *      The DEFAULT partition (no upper bound) is never droppable.
 *   2. Per-org shorter windows are enforced by bounded ranged DELETEs within
 *      live partitions - never a partition drop - so one org's short window can
 *      never delete another org's rows in a shared month.
 * Also ages out expired basis_explanations. No hour->day rollup (spec).
 */
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { getDb } from '../utils/db.js';
import { listOrgIds, orgDb, withOrgScope } from '../utils/org-scope.js';

export interface BasisRetentionSweepJobData {
  defaultExplanationTtlSeconds?: number;
}

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

export async function processBasisRetentionSweepJob(
  job: Job<BasisRetentionSweepJobData>,
  logger: Logger,
): Promise<void> {
  const start = Date.now();
  const ttl = job.data?.defaultExplanationTtlSeconds ?? 3600;

  // Every basis_* table is RLS-protected: the orgs come from a definer function that returns org
  // ids only (migration 0371) and each org's settings, snapshots and explanations are read and
  // pruned with that org bound (#447). Unbound, no org had a window, every org looked unbounded
  // and nothing was ever pruned.
  const policies: Array<{ organization_id: string; snapshot_max_age_days: number | null }> = [];
  // "anyUnbounded" must consider EVERY org that has snapshots, not just those
  // with a basis_org_settings row - an org with no row defaults to unbounded
  // (settings.service getSettings returns null). A coarse partition DROP is
  // global, so if ANY org with data is unbounded we must skip the coarse tier
  // entirely, or we would destroy that org's history (stability review #47).
  let anyUnbounded = false;
  let deletedRows = 0;
  for (const orgId of await listOrgIds('basis_engine')) {
    const r = await withOrgScope(orgId, () => sweepOrg(orgId, ttl));
    if (r.policy) policies.push(r.policy);
    if (r.unbounded) anyUnbounded = true;
    deletedRows += r.deletedRows;
  }

  // --- Coarse tier: drop whole month partitions past the platform-wide MAX --
  let droppedPartitions: string[] = [];
  if (!anyUnbounded && policies.length > 0) {
    const maxDays = Math.max(...policies.map((p) => p.snapshot_max_age_days as number));
    droppedPartitions = await dropPartitionsOlderThan(maxDays);
  }

  logger.info(
    {
      jobId: job.id,
      anyUnbounded,
      deletedRows,
      droppedPartitions,
      durationMs: Date.now() - start,
    },
    'basis-retention-sweep: done',
  );
}

/**
 * One org's pass, inside its org scope: its window, whether it holds snapshots with no bounded
 * window, the bounded ranged DELETE (safe within shared partitions), and expired explanations.
 */
async function sweepOrg(
  orgId: string,
  ttlSeconds: number,
): Promise<{
  policy: { organization_id: string; snapshot_max_age_days: number | null } | null;
  unbounded: boolean;
  deletedRows: number;
}> {
  const db = orgDb();
  const policy =
    rows<{ organization_id: string; snapshot_max_age_days: number | null }>(
      await db.execute(sql`
        SELECT organization_id, snapshot_max_age_days FROM basis_org_settings
        WHERE organization_id = ${orgId}
      `),
    )[0] ?? null;
  const hasSnapshots =
    rows<{ one: number }>(
      await db.execute(sql`
        SELECT 1 AS one FROM basis_metric_snapshots WHERE organization_id = ${orgId} LIMIT 1
      `),
    ).length > 0;
  const unbounded = hasSnapshots && (policy === null || policy.snapshot_max_age_days == null);

  let deletedRows = 0;
  if (policy && policy.snapshot_max_age_days != null) {
    const res = await db.execute(sql`
      DELETE FROM basis_metric_snapshots
      WHERE organization_id = ${orgId}
        AND captured_at < now() - (${policy.snapshot_max_age_days} || ' days')::interval
    `);
    deletedRows = (res as { count?: number }).count ?? 0;
  }

  // --- Expire cached explanations ----------------------------------------
  await db.execute(sql`
    DELETE FROM basis_explanations
    WHERE organization_id = ${orgId}
      AND computed_at < now() - (${ttlSeconds} || ' seconds')::interval
  `);

  return { policy, unbounded, deletedRows };
}

/**
 * Coarse tier: drop whole month partitions whose upper bound is past maxDays. Partition DDL on
 * the catalog, not a row read, so it runs on the worker's pool.
 */
async function dropPartitionsOlderThan(maxDays: number): Promise<string[]> {
  const db = getDb();
  const droppedPartitions: string[] = [];
  const parts = rows<{ child: string; upper: string | null }>(
    await db.execute(sql`
      SELECT c.relname AS child,
             pg_get_expr(c.relpartbound, c.oid) AS bound
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'basis_metric_snapshots'
    `),
  ) as unknown as { child: string; bound: string | null }[];
  const floor = new Date(Date.now() - maxDays * 86400_000);
  for (const part of parts) {
    // Never drop DEFAULT (its bound expression is 'DEFAULT', no upper bound).
    if (!part.bound || part.bound.includes('DEFAULT')) continue;
    const m = part.bound.match(/TO \('([^']+)'\)/);
    if (!m) continue;
    const upper = new Date(m[1]!);
    if (upper < floor) {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS ${part.child}`));
      droppedPartitions.push(part.child);
    }
  }
  return droppedPartitions;
}
