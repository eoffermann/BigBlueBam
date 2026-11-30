import { sql } from 'drizzle-orm';
import { BurnExtractionStatus } from '@bigbluebam/shared';

/**
 * Stranded-extraction re-drive (#500), the Burn analogue of Bulwark's #464 backstop. Runs on the
 * claim-reap tick (every 5 min, POST /v1/internal/engines/claim-reap).
 *
 * An extraction job that waits on a SOW's virus scan defers without spending attempts, but it can
 * still give up (a scan pending for over a day, a worker restart that loses it, Redis trouble at
 * create time). Before this tick nothing re-queued such an engagement: the scan finished `clean`
 * and the engagement sat with no ledger and no error. This finds, per org:
 *
 *  - `awaiting_scan`: the job was waiting on the scan and the current version's scan has since
 *    resolved (any verdict but pending). A clean file is extracted; an infected or failed one
 *    records `not_clean` with its reason, so this never loops.
 *  - `not_clean` whose current version is now `clean` (rescanned, or a clean copy uploaded).
 *  - `pending` with a readable file, no extraction run at all, and at least STRANDED_AFTER_MINUTES
 *    old (its first job was lost before it reached the engine). Any job that reaches the engine
 *    or gives up writes a run row, so each engagement is re-driven here at most once.
 *
 * Each is enqueued only when no live job for the engagement exists (waiting, delayed, active...),
 * so a job deferring on its scan is left alone and a tick never queues a duplicate. The extraction
 * engine's unchanged-hash skip makes a redundant run cheap regardless.
 */

const STRANDED_AFTER_MINUTES = 10;
// burn_engagements.extraction_status values, from the shared enum (#503).
const STATUS = BurnExtractionStatus.enum;
const MAX_PER_ORG = 100;

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

export interface RedriveCandidate {
  engagement_id: string;
  extraction_status: BurnExtractionStatus;
  version_scan_status: string | null;
}

export interface ExtractionRedriveDeps {
  orgIds: () => Promise<string[]>;
  candidates: (orgId: string) => Promise<RedriveCandidate[]>;
  liveEngagementIds: () => Promise<Set<string>>;
  enqueue: (data: { organization_id: string; engagement_id: string }) => Promise<boolean>;
}

type Log = { info: (o: unknown, m?: string) => void; warn?: (o: unknown, m?: string) => void };

async function defaultDeps(): Promise<ExtractionRedriveDeps> {
  // Imported lazily so the decision logic below is testable without a database or Redis.
  const [{ runInOrgScope }, { allBurnOrgIds }, queue] = await Promise.all([
    import('../../plugins/rls.js'),
    import('./rollup.engine.js'),
    import('../../lib/queue.js'),
  ]);
  return {
    orgIds: allBurnOrgIds,
    candidates: (orgId) =>
      runInOrgScope(orgId, async (tx) =>
        rows<RedriveCandidate>(
          await tx.execute(sql`
            SELECT e.id AS engagement_id, e.extraction_status, v.scan_status AS version_scan_status
              FROM burn_engagements e
              JOIN bin_assets a ON a.id = e.bin_asset_id AND a.org_id = e.organization_id
              JOIN bin_asset_versions v ON v.id = a.current_version_id AND v.asset_id = a.id
             WHERE e.organization_id = ${orgId}
               AND v.object_key IS NOT NULL
               AND (
                 (e.extraction_status = ${STATUS.awaiting_scan} AND v.scan_status IS DISTINCT FROM 'pending')
                 OR (e.extraction_status = ${STATUS.not_clean} AND v.scan_status = 'clean')
                 OR (e.extraction_status = ${STATUS.pending}
                     AND e.updated_at < now() - make_interval(mins => ${STRANDED_AFTER_MINUTES}::int)
                     AND NOT EXISTS (
                       SELECT 1 FROM burn_extraction_runs r
                        WHERE r.organization_id = e.organization_id AND r.engagement_id = e.id
                     ))
               )
             ORDER BY e.updated_at
             LIMIT ${MAX_PER_ORG}
          `),
        ),
      ),
    liveEngagementIds: queue.liveExtractionEngagementIds,
    enqueue: queue.enqueueExtraction,
  };
}

export async function redriveStrandedExtractions(
  orgId: string | null,
  log: Log,
  deps?: ExtractionRedriveDeps,
): Promise<{ orgs: number; candidates: number; enqueued: number; skipped_live: number; enqueue_failed: number }> {
  const started = Date.now();
  const d = deps ?? (await defaultDeps());
  const orgIds = orgId ? [orgId] : await d.orgIds();
  log.info({ orgs: orgIds.length }, 'burn extraction-redrive: starting (engagements waiting on a scan or never extracted)');
  let candidates = 0;
  let enqueued = 0;
  let skippedLive = 0;
  let enqueueFailed = 0;
  // Read the live jobs once, and only when there is something to re-drive.
  let live: Set<string> | null = null;
  for (const [i, oid] of orgIds.entries()) {
    const found = await d.candidates(oid);
    if (found.length === 0) continue;
    candidates += found.length;
    live ??= await d.liveEngagementIds();
    for (const c of found) {
      if (live.has(c.engagement_id)) {
        skippedLive += 1;
        continue;
      }
      const ok = await d.enqueue({ organization_id: oid, engagement_id: c.engagement_id });
      if (ok) {
        enqueued += 1;
        // A later org in the same tick never sees this engagement, but keep the set honest.
        live.add(c.engagement_id);
      } else {
        enqueueFailed += 1;
      }
      log.info(
        { org_id: oid, engagement_id: c.engagement_id, extraction_status: c.extraction_status, scan: c.version_scan_status, ok },
        ok
          ? `burn extraction-redrive: org ${i + 1}/${orgIds.length}, re-enqueued an extraction (${c.extraction_status})`
          : `burn extraction-redrive: org ${i + 1}/${orgIds.length}, could not enqueue (${c.extraction_status}); the next tick tries again`,
      );
    }
  }
  const summary = { orgs: orgIds.length, candidates, enqueued, skipped_live: skippedLive, enqueue_failed: enqueueFailed };
  log.info({ ...summary, elapsedMs: Date.now() - started }, 'burn extraction-redrive: done');
  return summary;
}
