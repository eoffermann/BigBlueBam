/**
 * Braid candidate retention sweep (Braid design spec §4.6, ST8). Daily cron '50 3 * * *'.
 *
 * Purges terminal-status match candidates (merged / rejected / superseded) older than the
 * per-org rescan_max_age_days. NEVER touches braid_merge_decisions (the immutable audit
 * trail). Bounded ranged DELETEs per org so one org's short window can't delete another's
 * rows. Modeled on basis-retention-sweep.job.ts.
 */

import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { listOrgIds, orgDb, withOrgScope } from '../utils/org-scope.js';

export interface BraidCandidateRetentionJobData {
  organization_id?: string;
}

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

export async function processBraidCandidateRetentionJob(
  job: Job<BraidCandidateRetentionJobData>,
  logger: Logger,
): Promise<void> {
  const started = Date.now();
  const scopeOrg = job.data?.organization_id;

  // braid_org_settings and braid_match_candidates are RLS-protected: the orgs come from a definer
  // function that returns org ids only (migration 0371) and each org's window is read and applied
  // with that org bound (#447).
  const orgIds = scopeOrg ? [scopeOrg] : await listOrgIds('braid_engine');

  let deleted = 0;
  let orgsSwept = 0;
  for (const orgId of orgIds) {
    const swept = await withOrgScope(orgId, async () => {
      const db = orgDb();
      // Per-org window. rescan_max_age_days NULL = never expire a candidate (spec 3.1).
      const policy = rows<{ rescan_max_age_days: number | null }>(
        await db.execute(sql`
          SELECT rescan_max_age_days FROM braid_org_settings WHERE organization_id = ${orgId}
        `),
      )[0];
      if (policy?.rescan_max_age_days == null) return null;
      const res = await db.execute(sql`
        DELETE FROM braid_match_candidates
         WHERE organization_id = ${orgId}
           AND status IN ('merged', 'rejected', 'superseded')
           AND created_at < now() - (${policy.rescan_max_age_days} || ' days')::interval
      `);
      return (res as { count?: number }).count ?? 0;
    });
    if (swept === null) continue;
    deleted += swept;
    orgsSwept += 1;
  }

  logger.info(
    { jobId: job.id, orgsSwept, deleted, elapsedMs: Date.now() - started },
    'braid-candidate-retention: done',
  );
}
