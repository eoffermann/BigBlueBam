/**
 * Bulwark obligation-extraction (Bulwark spec §4.1 / §9.2). Event-driven queue consumer.
 *
 * Enqueued by bulwark-api's POST /contracts + /contracts/:id/extract with { org_id, contract_id }.
 * The worker owns the Bin BYTE path (spec §9.2): it resolves the contract's bin.asset current
 * version from the shared DB, reads it only once that version passed the AV scan
 * (isBinVersionReadable under Bin's serving rule, #493), reads the bytes via @bigbluebam/storage (exactly like bin-transcode /
 * bin-av-scan), extracts text (PDF text layer best-effort; a scanned/image-only PDF yields ~zero
 * text and the engine flags it), computes source_doc_hash, and POSTs the text to bulwark-api's
 * /v1/internal/run-extraction, which runs the checkpointed LLM-extraction engine (chunk, verify
 * cited spans, compute the identity-stable dedup_key, upsert, supersession-aware).
 *
 * Idempotent: the engine hash-skips an unchanged doc after a succeeded run and upserts on the
 * stable dedup_key, so a re-run never orphans an armed clock. Bounded retry + backoff via BullMQ.
 * The engine claims the contract (#426), so a retry while an extraction is still running answers
 * in_progress and starts nothing; a 4xx or an oversized body fails once (UnrecoverableError).
 *
 * Start-and-poll (#434): the start call answers at once with the run id and the extraction runs
 * inside bulwark-api; this job polls POST /v1/internal/extraction-status every 15 s, logging the
 * chunk count each time, until the run ends. It used to hold one request open for the whole run,
 * which Node fetch's 300 s headers timeout cut off on any contract of a few chunks.
 */
import { createHash } from 'node:crypto';
import { type Job, UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import {
  BIN_SERVE_READ_POLICY,
  binVersionReadAction,
  type BinVersionScanRow,
  BULWARK_EXTRACT_JOB_OPTS,
  BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES,
  LLM_CALL_TIMEOUT_MAX_MS,
  bulwarkExtractionBusyDetailSchema,
  bulwarkExtractionCapacityDetailSchema,
  bulwarkExtractionChunkCount,
  bulwarkExtractionNotStartedResultSchema,
  bulwarkExtractionRunProgressSchema,
  bulwarkRunExtractionResultSchema,
  type BulwarkExtractObligationsJobData,
  type BulwarkExtractionNotStartedReason,
  type BulwarkExtractionNotStartedRequest,
  type BulwarkRunExtractionRequest,
} from '@bigbluebam/shared';
import { deferJob } from '../utils/job-deferral.js';
import { orgDb, withOrgScope } from '../utils/org-scope.js';
import { readBinDocument } from '../utils/document-read.js';
import { BulwarkHttpError, parseBulwarkData, parseBulwarkErrorDetail, postBulwark } from './bulwark-shared.js';

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

// Best-effort text extraction. Plain text decodes directly; a PDF text layer is approximated by
// pulling parenthesized/hex string tokens out of the content streams (good enough to feed the
// LLM extractor; a scanned/image-only PDF has no such tokens and yields ~empty text, which the
// engine surfaces as zero obligations - the spec's documented behavior for image-only docs).
function extractText(buf: Buffer, contentType: string | null): string {
  const isPdf = (contentType ?? '').includes('pdf') || buf.subarray(0, 5).toString('latin1') === '%PDF-';
  if (!isPdf) return buf.toString('utf8');
  const latin = buf.toString('latin1');
  const out: string[] = [];
  // Text-show operators wrap literal strings in ( ... ); pull those runs.
  const re = /\(((?:\\.|[^\\()])*)\)\s*T[jJ]/g;
  for (const m of latin.matchAll(re)) {
    const s = (m[1] ?? '')
      .replace(/\\([()\\])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t');
    if (s.trim()) out.push(s);
  }
  return out.join(' ');
}

export const EXTRACT_POLL_INTERVAL_MS = 15_000;
export const EXTRACT_TRANSIENT_MAX_CONSECUTIVE = 6;
/** How many times the start call may answer in_progress before the live run's row exists. */
export const EXTRACT_START_MAX_TRIES = 8;
/**
 * #450 / #464: how long one stretch of waiting at bulwark-api's per-process extraction cap (429
 * EXTRACTION_CAPACITY) may last. A deferral spends no BullMQ attempt. The bound is elapsed time,
 * not a count: the old lifetime count (120, never reset) ran out after about an hour, and from then
 * on every 429 burned an attempt at once, so the tail of a bulk upload failed for good. Past this
 * the job throws once (one attempt, BullMQ backoff) and the next attempt starts a fresh window; the
 * stretch is reset when the run starts. A job that still runs out of attempts leaves its contract
 * `pending`, and the re-drive tick re-queues it (#464 stranded backstop).
 */
export const EXTRACT_CAPACITY_DEFER_WINDOW_MS = 6 * 60 * 60_000;
/** Without a lock token to defer with, how many times the job waits in place on a 429 instead. */
export const EXTRACT_CAPACITY_MAX_WAITS = 8;
const EXTRACT_CAPACITY_FALLBACK_WAIT_MS = 30_000;

export interface ExtractJobDeps {
  post?: typeof postBulwark;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type ExtractJob = Pick<Job<BulwarkExtractObligationsJobData>, 'id' | 'data' | 'attemptsMade' | 'timestamp' | 'updateData'> &
  Partial<Pick<Job<BulwarkExtractObligationsJobData>, 'moveToDelayed' | 'opts'>>;

/**
 * The run a 409 EXTRACTION_BUSY waits on (#451): its id, its remaining chunks (null when bulwark-api
 * did not say), and a key that changes whenever the holder or its progress changes.
 */
function busyHolder(err: BulwarkHttpError): { runId: string | null; remaining: number | null; key: string } {
  // The shared detail contract (#456). An answer without it (an older bulwark-api) waits on this
  // job's own size, as before #451.
  const d = parseBulwarkErrorDetail(bulwarkExtractionBusyDetailSchema, err);
  const runId = d?.run_id ?? null;
  return { runId, remaining: d?.remaining_chunks ?? null, key: `${runId ?? '?'}:${d?.last_processed_chunk ?? '?'}` };
}

/**
 * Start (or rejoin) the contract's extraction, then poll its run row until it ends (#434).
 *
 * The run id is saved on the job (updateData) as soon as the engine names it, so a BullMQ retry of
 * this job polls that run instead of posting the start again. Together with requested_at (the job's
 * creation time), which makes the engine answer already_ran for a run of this document that ended
 * after the job was created, a retry can never start a second full extraction (#437).
 */
export async function processBulwarkExtractJob(
  job: ExtractJob,
  logger: Logger,
  deps: ExtractJobDeps = {},
  token?: string,
): Promise<void> {
  const { org_id, contract_id } = job.data;
  const io: Required<ExtractJobDeps> = { post: deps.post ?? postBulwark, sleep: deps.sleep ?? realSleep };
  const started = Date.now();
  logger.info({ jobId: job.id, org_id, contract_id, attempt: job.attemptsMade + 1 }, 'bulwark-extract: starting');

  let runId = job.data.run_id ?? null;
  if (runId) {
    logger.info({ jobId: job.id, run_id: runId }, 'bulwark-extract: retry of a job whose run already started; polling that run');
  } else {
    const begun = await startExtraction(job, logger, io, token);
    if (begun === null) return;
    runId = begun;
    // #464: the run started, so the capacity wait is over; nothing carries into a retry.
    const { capacity_since: _s, capacity_deferrals: _d, ...rest } = job.data;
    await job.updateData({ ...rest, run_id: runId });
  }
  await pollExtractionRun(job, logger, io, runId, started);
}

// Read the bytes, post the start, and answer the run id to poll (null when there is nothing to
// poll: the job is done).
async function startExtraction(
  job: ExtractJob,
  logger: Logger,
  io: Required<ExtractJobDeps>,
  token: string | undefined,
): Promise<string | null> {
  const { org_id, contract_id } = job.data;

  // bulwark_contracts is RLS-protected: read it with the job's org bound (#447).
  const contract = await withOrgScope(org_id, async () =>
    rows<{ bin_asset_id: string; object_key: string | null; content_type: string | null } & BinVersionScanRow>(
      await orgDb().execute(sql`
        SELECT c.bin_asset_id, v.object_key, v.content_type,
               a.id AS asset_id, a.org_id AS asset_org_id,
               v.id AS version_id, v.asset_id AS version_asset_id, v.scan_status AS version_scan_status
          FROM bulwark_contracts c
          LEFT JOIN bin_assets a ON a.id = c.bin_asset_id
          LEFT JOIN bin_asset_versions v ON v.id = a.current_version_id
         WHERE c.id = ${contract_id} AND c.organization_id = ${org_id}
         LIMIT 1
      `),
    )[0],
  );
  if (!contract) {
    logger.warn({ jobId: job.id, contract_id }, 'bulwark-extract: contract not found; skipping');
    return null;
  }
  if (!contract.object_key) {
    logger.warn(
      { jobId: job.id, contract_id, bin_asset_id: contract.bin_asset_id },
      'bulwark-extract: bin asset has no object key; cannot read bytes (skipping)',
    );
    await reportNotStarted(job, logger, io, 'no_file');
    return null;
  }
  // #493: the contract's current Bin version must have passed the AV scan (or scanning is off)
  // before its bytes are read; it used to be read with no scan check at all. A scan still to come
  // is an ordinary retry with nothing reported (a job that runs out of attempts leaves the contract
  // pending for the #464 re-drive); an infected or failed scan is reported and never read.
  const scan = binVersionReadAction(
    contract,
    { orgId: org_id, assetId: contract.bin_asset_id, versionId: contract.version_id ?? '' },
    BIN_SERVE_READ_POLICY,
  );
  if (scan === 'wait') {
    logger.info({ jobId: job.id, contract_id }, 'bulwark-extract: the document has not been virus-scanned yet; retrying after backoff');
    throw new Error('bulwark-extract: the Bin file is still waiting for its virus scan');
  }
  if (scan === 'refuse') {
    logger.warn(
      { jobId: job.id, contract_id, version_scan_status: contract.version_scan_status },
      'bulwark-extract: the document did not pass the virus scan; not reading it',
    );
    await reportNotStarted(job, logger, io, 'not_clean');
    return null;
  }

  logger.info({ jobId: job.id, object_key: contract.object_key }, 'bulwark-extract: reading bin bytes');
  // #469: storage trouble (an outage, a network or credential error, storage not configured) is
  // THROWN by the read and reaches BullMQ as an ordinary retry with nothing reported, on
  // every attempt including the last. The contract stays `pending` (or keeps its waiting version),
  // so the #464 stranded and #451 pending-version re-drives start it again once storage is back.
  const doc = await readBinDocument(contract.object_key);
  if (doc.outcome === 'too_large') {
    // #507: the file is over WORKER_DOCUMENT_MAX_BYTES, so it is never read. Permanent for this
    // version: recording the reason sets a never-extracted contract failed and clears the waiting
    // version this job covered, so no re-drive picks it up again; the job ends without a retry.
    logger.warn(
      { jobId: job.id, contract_id, size: doc.size, max_bytes: doc.maxBytes },
      'bulwark-extract: the document file is over the size limit; not reading it',
    );
    await reportNotStarted(job, logger, io, 'file_too_large');
    return null;
  }
  const buf = doc.outcome === 'read' ? doc.buffer : null;
  if (!buf) {
    // Storage answered that the object does not exist. Still retried (it may be mid-upload); on the
    // last attempt the file is taken to be gone, and the contract says so (#465).
    if (isLastAttempt(job)) await reportNotStarted(job, logger, io, 'unreadable');
    throw new Error(`bulwark-extract: object not readable: ${contract.object_key}`);
  }
  const sourceText = extractText(buf, contract.content_type);
  const sourceDocHash = createHash('sha256').update(buf).digest('hex');
  logger.info(
    { jobId: job.id, bytes: buf.length, text_chars: sourceText.length },
    'bulwark-extract: text extracted; invoking engine (POST /v1/internal/run-extraction)',
  );

  // Typed by the shared request contract the route validates against (#456).
  const body: BulwarkRunExtractionRequest = {
    org_id,
    contract_id,
    source_text: sourceText,
    source_doc_hash: sourceDocHash,
    // The job's creation time: a run of this document that ended after it answered this job (#437).
    requested_at: new Date(job.timestamp).toISOString(),
  };
  // A body over the route's cap can never be accepted; fail once with the reason instead of
  // retrying a 413 five times (#426). Same constant as the route's bodyLimit.
  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyBytes > BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES) {
    await reportNotStarted(job, logger, io, 'too_large');
    throw new UnrecoverableError(
      `bulwark-extract: contract text is ${bodyBytes} bytes, over the ${BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES}-byte extraction limit; not retrying`,
    );
  }

  const chunks = bulwarkExtractionChunkCount(sourceText.length);
  // #436 / #451: while another version's run holds the claim, wait here for as long as that run's
  // remaining work can take (re-sized each time it makes progress) before handing the job back to
  // BullMQ's backoff.
  let busyMaxWaits = 0;
  let busyHolderKey: string | null = null;
  let busyWaits = 0;
  let startingWaits = 0;
  let capacityWaits = 0;
  for (;;) {
    let res: Awaited<ReturnType<typeof postBulwark>>;
    try {
      // The start answers at once (the run continues in bulwark-api); the bound covers uploading
      // a large contract body, not the extraction.
      res = await io.post('/v1/internal/run-extraction', body, EXTRACT_START_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof BulwarkHttpError && err.status === 429) {
        // #450: bulwark-api is running as many extractions as it allows. Not a failure: put the
        // job back in the delayed set (no attempt spent, no worker slot held) and start later.
        const waitMs =
          parseBulwarkErrorDetail(bulwarkExtractionCapacityDetailSchema, err)?.retry_after_ms ?? EXTRACT_CAPACITY_FALLBACK_WAIT_MS;
        // The shared attempt-free deferral (#504): throws DelayedError inside the window. Past it
        // the stretch is cleared and this throws once (one attempt spent, BullMQ backoff); the
        // next attempt waits afresh. With no lock token it waits in-process below.
        const deferral = await deferJob(job, token, {
          countKey: 'capacity_deferrals',
          sinceKey: 'capacity_since',
          windowMs: EXTRACT_CAPACITY_DEFER_WINDOW_MS,
          delayMs: waitMs,
          onDefer: ({ deferral: n, waitingMs }) =>
            logger.info(
              { jobId: job.id, waitMs, deferral: n, waitingMs, windowMs: EXTRACT_CAPACITY_DEFER_WINDOW_MS },
              'bulwark-extract: bulwark-api is at its extraction cap; putting this job back to start later',
            ),
        });
        if (deferral.kind === 'budget_spent') {
          throw new Error(
            `bulwark-extract: bulwark-api stayed at its extraction cap for ${Math.round(deferral.waitingMs / 60_000)} min (${deferral.deferrals} deferrals); retrying after backoff`,
          );
        }
        capacityWaits += 1;
        if (capacityWaits > EXTRACT_CAPACITY_MAX_WAITS) {
          throw new Error('bulwark-extract: bulwark-api is still at its extraction cap; retrying after backoff');
        }
        logger.info({ jobId: job.id, waitMs, capacityWaits }, 'bulwark-extract: bulwark-api is at its extraction cap; waiting to start');
        await io.sleep(waitMs);
        continue;
      }
      if (err instanceof BulwarkHttpError && err.status === 409) {
        // Another version of this contract is being extracted. Not done and not a failure: this
        // version must run after it, so wait, then retry (never UnrecoverableError, and never
        // reported as success).
        //
        // #451: the wait is sized from the run it waits on (the 409 carries its remaining chunks),
        // not from this version's text, and starts over whenever that run makes progress, so a
        // short amendment waits out a long master agreement. If it still gives up, bulwark-api has
        // recorded this version on the contract and re-queues it when that run ends.
        const holder = busyHolder(err);
        if (holder.key !== busyHolderKey) {
          busyHolderKey = holder.key;
          busyWaits = 0;
          const remaining = holder.remaining ?? chunks;
          busyMaxWaits = Math.ceil(extractionDeadlineMsForChunks(Math.max(1, remaining)) / EXTRACT_POLL_INTERVAL_MS);
        }
        busyWaits += 1;
        if (busyWaits > busyMaxWaits) {
          throw new Error(
            'bulwark-extract: another version of this contract is still being extracted and has stopped making progress; retrying after backoff (this version is re-queued when it ends)',
          );
        }
        logger.info(
          { jobId: job.id, busyWaits, busyMaxWaits, holderRunId: holder.runId, holderRemainingChunks: holder.remaining },
          `bulwark-extract: another version of this contract is being extracted (${holder.remaining ?? '?'} chunk(s) left); waiting to extract this one after it`,
        );
        await io.sleep(EXTRACT_POLL_INTERVAL_MS);
        continue;
      }
      // A 4xx (unknown contract, rejected body) is the same on every attempt: do not retry it. A
      // contract that still exists is told why (#465); a 404 means it is gone.
      if (err instanceof BulwarkHttpError && err.status >= 400 && err.status < 500) {
        if (err.status !== 404) await reportNotStarted(job, logger, io, 'rejected');
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
    // #456: the shared result contract; a status this worker does not know fails loudly.
    const data = parseBulwarkData(bulwarkRunExtractionResultSchema, res, 'run-extraction answer');
    const status = data.status;
    const runId = data.run_id;
    if (data.status === 'started') {
      logger.info(
        { jobId: job.id, run_id: data.run_id, chunks },
        `bulwark-extract: extraction started (${chunks} chunk(s), one AI call each, often 10-20 s per chunk); polling every ${EXTRACT_POLL_INTERVAL_MS / 1000} s`,
      );
      return data.run_id;
    }
    if (status === 'in_progress' && runId) {
      // A duplicate (or a retry that lost the start answer) of an extraction that is running:
      // follow that run to its end instead of starting another.
      logger.info({ jobId: job.id, run_id: runId }, 'bulwark-extract: an extraction of this contract is already running; following it');
      return runId;
    }
    if (status === 'in_progress') {
      // The claim is held but its run row is not written yet (the holder is between claim and
      // insert): ask again shortly.
      startingWaits += 1;
      if (startingWaits >= EXTRACT_START_MAX_TRIES) {
        throw new Error('bulwark-extract: another extraction kept the contract claimed without a run row; retrying later');
      }
      logger.info({ jobId: job.id, startingWaits }, 'bulwark-extract: another extraction is starting; asking again shortly');
      await io.sleep(EXTRACT_POLL_INTERVAL_MS);
      continue;
    }
    // skipped (unchanged since a successful run), already_ran (a run of this document ended
    // after this job was created) or parked (runs kept stopping without finishing, #452): nothing
    // to start or wait for.
    if (status === 'parked') {
      logger.warn(
        { jobId: job.id, org_id, contract_id, result: data },
        'bulwark-extract: this contract was paused after repeated runs stopped without finishing; a person must re-extract it',
      );
      return null;
    }
    logger.info({ jobId: job.id, org_id, contract_id, result: data }, `bulwark-extract: nothing to run (${status})`);
    return null;
  }
}

const EXTRACT_START_TIMEOUT_MS = 120_000;
const EXTRACT_STATUS_TIMEOUT_MS = 30_000;
const EXTRACT_REPORT_TIMEOUT_MS = 30_000;

/** True when a failure now is this job's last BullMQ attempt. */
function isLastAttempt(job: ExtractJob): boolean {
  const attempts = job.opts?.attempts ?? BULWARK_EXTRACT_JOB_OPTS.attempts;
  return job.attemptsMade + 1 >= attempts;
}

/**
 * #465: the job is ending before it could start the extraction. Tell bulwark-api why, so the
 * contract shows the reason and the waiting version this job covered is cleared (otherwise the
 * re-drive re-queues it, and this job downloads the document again, every five minutes forever).
 * Best effort: if the report is lost, the next re-queued job reports again.
 */
async function reportNotStarted(
  job: ExtractJob,
  logger: Logger,
  io: Required<ExtractJobDeps>,
  reason: BulwarkExtractionNotStartedReason,
): Promise<void> {
  const { org_id, contract_id } = job.data;
  const body: BulwarkExtractionNotStartedRequest = {
    org_id,
    contract_id,
    reason,
    requested_at: new Date(job.timestamp).toISOString(),
  };
  try {
    const res = await io.post('/v1/internal/extraction-not-started', body, EXTRACT_REPORT_TIMEOUT_MS);
    const outcome = parseBulwarkData(bulwarkExtractionNotStartedResultSchema, res, 'extraction-not-started answer');
    logger.warn(
      { jobId: job.id, org_id, contract_id, reason, ...outcome },
      `bulwark-extract: the extraction could not start (${reason}); recorded on the contract`,
    );
  } catch (err) {
    logger.warn(
      { jobId: job.id, org_id, contract_id, reason, err: (err as Error).message },
      'bulwark-extract: could not record why the extraction did not start; a later job will',
    );
  }
}

// Poll the run row until the run ends, stops without finishing, or runs past its deadline.
async function pollExtractionRun(
  job: ExtractJob,
  logger: Logger,
  io: Required<ExtractJobDeps>,
  runId: string,
  started: number,
): Promise<void> {
  const { org_id, contract_id } = job.data;
  let transient = 0;
  let deadlineMs: number | null = null;
  for (let poll = 1; ; poll++) {
    let res: Awaited<ReturnType<typeof postBulwark>>;
    try {
      res = await io.post('/v1/internal/extraction-status', { org_id, contract_id, run_id: runId }, EXTRACT_STATUS_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof BulwarkHttpError && err.status === 404) {
        logger.warn({ jobId: job.id, run_id: runId }, 'bulwark-extract: the run is gone; ending');
        return;
      }
      if (err instanceof BulwarkHttpError && err.status >= 400 && err.status < 500) {
        throw new UnrecoverableError(err.message);
      }
      transient += 1;
      if (transient >= EXTRACT_TRANSIENT_MAX_CONSECUTIVE) {
        // Thrown so BullMQ retries; the retry polls this same run (its id is on the job).
        throw new Error(`bulwark-extract: status poll failed ${transient} times in a row (last: ${(err as Error).message})`);
      }
      logger.warn({ jobId: job.id, run_id: runId, transient, err: (err as Error).message }, 'bulwark-extract: status poll failed; trying again');
      await io.sleep(EXTRACT_POLL_INTERVAL_MS);
      continue;
    }
    transient = 0;
    // #456: the shared run-progress contract (it used to be re-declared here by hand).
    const s = parseBulwarkData(bulwarkExtractionRunProgressSchema, res, 'extraction-status answer');
    const elapsedMs = Date.now() - started;
    if (deadlineMs === null) deadlineMs = extractionDeadlineMsForChunks(s.chunk_count ?? 1);
    const done = Math.max(0, s.last_processed_chunk + 1);
    logger.info(
      { jobId: job.id, run_id: runId, poll, status: s.status, elapsedMs },
      `bulwark-extract: run ${runId} ${s.status}, chunk ${done}/${s.chunk_count ?? '?'}, ${s.obligations_extracted} obligation(s), elapsed ${Math.round(elapsedMs / 1000)} s`,
    );
    if (s.status === 'interrupted') {
      // #463: bulwark-api was stopping (a deploy or restart) and gave the run up; its claim was
      // expired, so the stale-claim re-drive restarts it at its next tick. Not a failure.
      logger.warn(
        { jobId: job.id, org_id, contract_id, run_id: runId, elapsedMs },
        'bulwark-extract: the run was interrupted because bulwark-api was stopping; the re-drive tick restarts it',
      );
      return;
    }
    if (s.status !== 'running') {
      logger.info(
        { jobId: job.id, org_id, contract_id, run_id: runId, result: s, elapsedMs },
        `bulwark-extract: done (${s.status})`,
      );
      return;
    }
    if (!s.live) {
      // bulwark-api stopped mid-run; the stale claim frees itself and the re-drive tick
      // (bulwark-extract-redrive) re-enqueues the contract.
      logger.warn(
        { jobId: job.id, run_id: runId, elapsedMs },
        'bulwark-extract: the run stopped without finishing (bulwark-api went away); the re-drive tick re-enqueues it',
      );
      return;
    }
    if (elapsedMs > deadlineMs) {
      logger.warn(
        { jobId: job.id, run_id: runId, elapsedMs, deadlineMs },
        'bulwark-extract: the run is still going past its expected time; it continues in bulwark-api, ending this job',
      );
      return;
    }
    await io.sleep(EXTRACT_POLL_INTERVAL_MS);
  }
}

/**
 * How long a run of `chunks` chunks can be expected to take: one AI call per chunk, each bounded by
 * the proxy's ceiling, plus that chunk's writes, plus a margin. The poll gives up waiting (the run
 * keeps going) past this.
 */
export function extractionDeadlineMsForChunks(chunks: number): number {
  const perChunkMs = LLM_CALL_TIMEOUT_MAX_MS + 15_000; // the AI call plus that chunk's writes
  return Math.max(120_000, chunks * perChunkMs + 60_000);
}

/** The same deadline sized from the contract text (#426). */
export function extractionCallTimeoutMs(textChars: number): number {
  return extractionDeadlineMsForChunks(bulwarkExtractionChunkCount(textChars));
}
