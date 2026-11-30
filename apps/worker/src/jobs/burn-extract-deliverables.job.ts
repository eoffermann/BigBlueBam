/**
 * Burn deliverable-extraction (spec 4.1 / 8.1). Event-driven queue consumer, enqueued by
 * burn-api's POST /v1/engagements (with a bin_asset_id) and /v1/engagements/:id/extract.
 *
 * The worker owns the Bin BYTE path: it resolves the engagement's bin.asset current version from
 * the shared DB, reads its bytes only once that version passed the AV scan (isBinVersionReadable
 * under Bin's serving rule, #493), reads the bytes via @bigbluebam/storage (like bulwark-extract / bin-transcode),
 * best-effort text-extracts, computes source_doc_hash, and POSTs the text to burn-api's
 * /v1/internal/run-extraction, which runs the checkpointed LLM-extraction engine (chunk, verify
 * cited spans, dedup-key upsert). NO advisory lock is held across the LLM call (spec 4.0); a
 * retry resumes from last_processed_chunk rather than restarting at chunk zero.
 *
 * Idempotent: the engine hash-skips an unchanged doc after a succeeded run. Bounded retry/backoff
 * via BullMQ attempts.
 *
 * #500: a SOW whose virus scan is still pending is a deferral, not a failure. The job marks the
 * engagement `awaiting_scan` and puts itself back (moveToDelayed + DelayedError), which spends no
 * attempt and writes no system_errors row, for up to BURN_SCAN_WAIT_WINDOW_MS per stretch. If the
 * job still gives up, the engagement stays `awaiting_scan` and burn-api's claim-reap tick
 * re-queues it once the scan resolves (extraction-redrive.engine.ts). A SOW that fails the scan,
 * or a job that ends before the engine ever ran, records a `failed` run with a plain-language
 * reason the engagement page shows.
 */
import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import {
  BIN_SERVE_READ_POLICY,
  BurnExtractionStatus,
  binVersionReadAction,
  type BinVersionScanRow,
  type BurnExtractDeliverablesJobData,
} from '@bigbluebam/shared';

// burn_engagements.extraction_status values this job writes and reads, from the shared enum (#503).
const STATUS = BurnExtractionStatus.enum;
import { deferJob } from '../utils/job-deferral.js';
import { orgDb, withOrgScope } from '../utils/org-scope.js';
import { formatMiB, readBinDocument } from '../utils/document-read.js';
import { postBurn } from './burn-shared.js';

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

// Best-effort text extraction (same shape as bulwark-extract): plain text decodes directly; a PDF
// text layer is approximated from parenthesized show-operator strings. An image-only scan yields
// ~empty text and the engine surfaces zero deliverables (no OCR in v1, spec 4.1).
function extractText(buf: Buffer, contentType: string | null): string {
  const isPdf = (contentType ?? '').includes('pdf') || buf.subarray(0, 5).toString('latin1') === '%PDF-';
  if (!isPdf) return buf.toString('utf8');
  const latin = buf.toString('latin1');
  const out: string[] = [];
  const re = /\(((?:\\.|[^\\()])*)\)\s*T[jJ]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(latin)) !== null) {
    const s = (m[1] ?? '').replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
    if (s.trim()) out.push(s);
  }
  return out.join(' ');
}

/**
 * #500: how long one stretch of waiting for the SOW's virus scan may last. Each check-back is a
 * deferral that spends no attempt. Past this the job throws once (one attempt, BullMQ backoff) and
 * the next attempt starts a fresh stretch; a job that runs out of attempts leaves the engagement
 * `awaiting_scan` for the claim-reap re-drive.
 */
export const BURN_SCAN_WAIT_WINDOW_MS = 6 * 60 * 60_000;
const SCAN_RECHECK_MIN_MS = 30_000;
const SCAN_RECHECK_MAX_MS = 5 * 60_000;

/** How long to wait before the next scan check: 30 s doubling per deferral, at most 5 min. */
export function scanRecheckDelayMs(deferrals: number): number {
  return Math.min(SCAN_RECHECK_MAX_MS, SCAN_RECHECK_MIN_MS * 2 ** Math.min(deferrals, 10));
}

/** The reason an engagement shows when its SOW did not pass the virus scan (#500). */
export function notCleanReason(scanStatus: string | null | undefined): string {
  if (scanStatus === 'infected') {
    return 'The contract file was flagged by the virus scan, so it was not read. Upload a clean copy to Bin, then press Re-extract.';
  }
  if (scanStatus === 'error') {
    return 'The virus scan of the contract file failed, so it was not read. Rescan or re-upload the file in Bin, then press Re-extract.';
  }
  return 'The contract file could not be confirmed safe by the virus scan, so it was not read. Rescan or re-upload the file in Bin, then press Re-extract.';
}

/** The reason an engagement shows when its SOW file is over WORKER_DOCUMENT_MAX_BYTES (#507). */
export function tooLargeReason(maxBytes: number): string {
  return `The contract file is larger than the ${formatMiB(maxBytes)} limit for reading contracts, so it was not read. Upload a smaller copy to Bin, or split it, then press Re-extract.`;
}

type ExtractJob = Pick<Job<BurnExtractDeliverablesJobData>, 'id' | 'data' | 'attemptsMade' | 'updateData'> &
  Partial<Pick<Job<BurnExtractDeliverablesJobData>, 'moveToDelayed'>>;

/**
 * Record a `failed` run with a reason the engagement page shows, unless the latest run already
 * says exactly that (a re-extract of the same unreadable file adds no new row). Runs inside the
 * caller's org scope.
 */
async function recordNotStarted(
  organizationId: string,
  engagementId: string,
  status: BurnExtractionStatus,
  reason: string,
): Promise<void> {
  await orgDb().execute(sql`
    INSERT INTO burn_extraction_runs (organization_id, engagement_id, status, error, finished_at)
    SELECT ${organizationId}, ${engagementId}, 'failed', ${reason}, now()
     WHERE COALESCE((
       SELECT r.status || ':' || COALESCE(r.error, '') FROM burn_extraction_runs r
        WHERE r.organization_id = ${organizationId} AND r.engagement_id = ${engagementId}
        ORDER BY r.started_at DESC LIMIT 1
     ), '') <> ${`failed:${reason}`}
  `);
  await orgDb().execute(sql`
    UPDATE burn_engagements SET extraction_status = ${status}, updated_at = now()
     WHERE id = ${engagementId} AND organization_id = ${organizationId}
       AND extraction_status IS DISTINCT FROM ${status}
  `);
}

/**
 * The SOW's scan is still pending (#500). Mark the engagement `awaiting_scan` so the page says so,
 * then put the job back to look again later. A deferral spends no attempt and is not a failure,
 * so no system_errors row is written for it. Past the window (or with no lock token to defer
 * with) the job throws once, an ordinary retry.
 */
async function waitForScan(job: ExtractJob, logger: Logger, token: string | undefined): Promise<never> {
  const { organization_id, engagement_id } = job.data;
  await withOrgScope(organization_id, () =>
    orgDb().execute(sql`
      UPDATE burn_engagements SET extraction_status = ${STATUS.awaiting_scan}, updated_at = now()
       WHERE id = ${engagement_id} AND organization_id = ${organization_id}
         AND extraction_status NOT IN (${STATUS.awaiting_scan}, ${STATUS.not_applicable})
    `),
  );
  // The shared attempt-free deferral (#504). Throws DelayedError while the window lasts; past it
  // (or with no lock token) the stretch is cleared and this throws once: one attempt spent, BullMQ
  // backoff, and the next attempt waits afresh.
  const { deferrals, waitingMs } = await deferJob(job, token, {
    countKey: 'scan_deferrals',
    sinceKey: 'scan_wait_since',
    windowMs: BURN_SCAN_WAIT_WINDOW_MS,
    delayMs: scanRecheckDelayMs,
    endStretchWhenCannotDefer: true,
    onDefer: ({ deferral, waitingMs: waited, delayMs }) =>
      logger.info(
        { jobId: job.id, engagement_id, deferral, waitingMs: waited, delayMs },
        'burn-extract-deliverables: the SOW has not been virus-scanned yet; checking again later',
      ),
  });
  logger.info(
    { jobId: job.id, engagement_id, deferrals, waitingMs },
    'burn-extract-deliverables: the SOW is still waiting for its virus scan; retrying after backoff',
  );
  throw new Error(
    `burn-extract-deliverables: the Bin file is still waiting for its virus scan after ${Math.round(waitingMs / 60_000)} min`,
  );
}

export async function processBurnExtractDeliverablesJob(
  job: ExtractJob,
  logger: Logger,
  token?: string,
): Promise<void> {
  const { organization_id, engagement_id } = job.data;
  const started = Date.now();
  logger.info({ jobId: job.id, organization_id, engagement_id, attempt: job.attemptsMade + 1 }, 'burn-extract-deliverables: starting');

  // burn_engagements is RLS-protected: read it with the job's org bound (#447).
  const eng = await withOrgScope(organization_id, async () =>
    rows<{ bin_asset_id: string | null; object_key: string | null; content_type: string | null } & BinVersionScanRow>(
      await orgDb().execute(sql`
        SELECT e.bin_asset_id, v.object_key, v.content_type,
               a.id AS asset_id, a.org_id AS asset_org_id,
               v.id AS version_id, v.asset_id AS version_asset_id, v.scan_status AS version_scan_status
          FROM burn_engagements e
          LEFT JOIN bin_assets a ON a.id = e.bin_asset_id
          LEFT JOIN bin_asset_versions v ON v.id = a.current_version_id
         WHERE e.id = ${engagement_id} AND e.organization_id = ${organization_id}
         LIMIT 1
      `),
    )[0],
  );
  if (!eng) {
    logger.warn({ jobId: job.id, engagement_id }, 'burn-extract-deliverables: engagement not found; skipping');
    return;
  }
  if (!eng.bin_asset_id || !eng.object_key) {
    logger.warn({ jobId: job.id, engagement_id }, 'burn-extract-deliverables: no bin asset / object key; nothing to extract');
    return;
  }
  // #493: the SOW's current version must have passed the AV scan (or scanning is off) before its
  // bytes are read; it used to be read with no scan check at all. #500: a scan still to come is a
  // deferral that spends no attempt; an infected or failed one is never read and says why.
  const action = binVersionReadAction(
    eng,
    { orgId: organization_id, assetId: eng.bin_asset_id, versionId: eng.version_id ?? '' },
    BIN_SERVE_READ_POLICY,
  );
  if (action === 'wait') {
    return waitForScan(job, logger, token);
  }
  if (action === 'refuse') {
    const reason = notCleanReason(eng.version_scan_status);
    await withOrgScope(organization_id, () => recordNotStarted(organization_id, engagement_id, STATUS.not_clean, reason));
    logger.warn(
      { jobId: job.id, engagement_id, version_scan_status: eng.version_scan_status },
      'burn-extract-deliverables: the SOW did not pass the virus scan; not reading it (reason recorded on the engagement)',
    );
    return;
  }

  // The scan gate passed: the engagement is no longer waiting on it (#500). An engagement that
  // already has a ledger goes back to `extracted`, so an unchanged-hash skip leaves it right.
  await withOrgScope(organization_id, () =>
    orgDb().execute(sql`
      UPDATE burn_engagements
         SET extraction_status = CASE WHEN extracted_at IS NOT NULL THEN ${STATUS.extracted} ELSE ${STATUS.pending} END,
             updated_at = now()
       WHERE id = ${engagement_id} AND organization_id = ${organization_id}
         AND extraction_status IN (${STATUS.awaiting_scan}, ${STATUS.not_clean})
    `),
  );

  logger.info({ jobId: job.id, object_key: eng.object_key }, 'burn-extract-deliverables: reading bin bytes');
  const doc = await readBinDocument(eng.object_key);
  if (doc.outcome === 'too_large') {
    // #507: over WORKER_DOCUMENT_MAX_BYTES, so never read. Permanent for this version: a `failed`
    // run with the reason, and `rejected_limits`, which the claim-reap re-drive never selects. The
    // job ends without a retry; a new upload and Re-extract start over.
    const reason = tooLargeReason(doc.maxBytes);
    await withOrgScope(organization_id, () => recordNotStarted(organization_id, engagement_id, STATUS.rejected_limits, reason));
    logger.warn(
      { jobId: job.id, engagement_id, size: doc.size, max_bytes: doc.maxBytes },
      'burn-extract-deliverables: the SOW file is over the size limit; not reading it (reason recorded on the engagement)',
    );
    return;
  }
  if (doc.outcome === 'missing') throw new Error(`burn-extract-deliverables: object not readable: ${eng.object_key}`);
  const buf = doc.buffer;

  const sourceText = extractText(buf, eng.content_type);
  const sourceDocHash = createHash('sha256').update(buf).digest('hex');
  logger.info({ jobId: job.id, bytes: buf.length, text_chars: sourceText.length }, 'burn-extract-deliverables: text extracted; invoking engine');

  const res = await postBurn('/v1/internal/run-extraction', {
    organization_id, engagement_id, source_text: sourceText, source_doc_hash: sourceDocHash, doc_bytes: buf.length,
  });
  logger.info({ jobId: job.id, organization_id, engagement_id, result: res.data, elapsedMs: Date.now() - started }, 'burn-extract-deliverables: done');
}

/**
 * Dead-letter handler: called once BullMQ has exhausted every retry for an extraction job.
 * Without it a run left `partial` by a transient failure (e.g. a throttle that never cleared
 * within the retry budget) would sit `partial` forever, reading to the operator as "still
 * extracting". Flip the latest running/partial run for the engagement to `failed` with the
 * error so it surfaces as needing attention (a manual /extract re-enqueues a fresh run).
 *
 * #500: a job that gave up before the engine ever ran has no run to flip. It now records a
 * `failed` run with the reason, so the engagement says why there is no ledger, except when the
 * engagement is `awaiting_scan`: that one is still waiting for its virus scan, says so, and is
 * re-queued by the claim-reap re-drive once the scan resolves. Best-effort and never throws.
 */
export async function burnExtractDeliverablesDlq(
  data: BurnExtractDeliverablesJobData,
  err: Error,
  logger: Logger,
): Promise<void> {
  try {
    const message = String(err?.message ?? 'extraction failed after retries').slice(0, 400);
    // burn_extraction_runs is RLS-protected: the give-up write runs with the job's org bound.
    const outcome = await withOrgScope(data.organization_id, async () => {
      const flipped = rows<{ id: string }>(
        await orgDb().execute(sql`
          UPDATE burn_extraction_runs
             SET status = 'failed',
                 error = ${message},
                 finished_at = now()
           WHERE id = (
             SELECT id FROM burn_extraction_runs
              WHERE organization_id = ${data.organization_id}
                AND engagement_id = ${data.engagement_id}
                AND status IN ('running', 'partial')
              ORDER BY started_at DESC
              LIMIT 1
           )
          RETURNING id
        `),
      );
      if (flipped.length > 0) return 'marked_run_failed' as const;
      const eng = rows<{ extraction_status: BurnExtractionStatus }>(
        await orgDb().execute(sql`
          SELECT extraction_status FROM burn_engagements
           WHERE id = ${data.engagement_id} AND organization_id = ${data.organization_id}
           LIMIT 1
        `),
      )[0];
      if (!eng) return 'engagement_gone' as const;
      if (eng.extraction_status === STATUS.awaiting_scan) return 'left_awaiting_scan' as const;
      await recordNotStarted(
        data.organization_id,
        data.engagement_id,
        eng.extraction_status === STATUS.pending ? STATUS.failed : eng.extraction_status,
        `Extraction could not start after several tries (${message}). Press Re-extract to try again.`,
      );
      return 'recorded_not_started' as const;
    });
    logger.error(
      { organization_id: data.organization_id, engagement_id: data.engagement_id, outcome },
      `burn-extract-deliverables: DLQ give-up (${outcome})`,
    );
  } catch (e) {
    logger.error({ err: e, engagement_id: data.engagement_id }, 'burn-extract-deliverables: DLQ handler failed');
  }
}
