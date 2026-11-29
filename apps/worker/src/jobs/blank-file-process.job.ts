/**
 * Blank submission file-processing sweep.
 *
 * Picks up submissions where `file_processing_status = 'pending'` and processes
 * their uploaded attachments for real:
 *
 *   1. Each attachment descriptor (written by the blank-api public upload
 *      endpoint) carries a `storage_key` pointing at an object in MinIO.
 *   2. We stat the object to confirm it actually landed and read its real size.
 *   3. We validate the filename extension + declared content-type against the
 *      allowlist (SVG and unknown types are rejected).
 *   4. We record the canonical object key, an app-served download path, and a
 *      24h presigned URL on `processed_files` so the responses UI can link to
 *      the stored file.
 *
 * On any rejection (disallowed type, MIME mismatch, missing object) the
 * submission flips to `failed` with a human-readable `file_processing_error`;
 * otherwise it flips to `completed`. Storage trouble (an outage, not a missing
 * object) throws out of the stat, so the submission stays `pending` and a later
 * sweep retries it (#469). That deferral is bounded (#482): each one counts on the
 * row (file_processing_attempts) and pushes the next try out on a backoff
 * (file_processing_next_attempt_at); the sweep picks rows whose time has come,
 * fewest deferrals first; and at STORAGE_DEFER_CAP the submission is marked
 * `failed` with a system_errors row. A worker with no storage settings records
 * STORAGE_NOT_CONFIGURED, and a sweep that deferred rows records
 * BLANK_STORAGE_DEFERRED (both at most hourly). A failed stat is charged only when
 * storage answered in that sweep (#485); when it answered for no submission,
 * every failed submission waits uncharged and the sweep records
 * STORAGE_UNAVAILABLE. Submissions the cap failed are checked hourly and go back
 * to pending once their objects answer, at most STORAGE_RECOVERY_CAP times (#490).
 * Every stat is bounded by the worker storage helpers' timeout, a breaker stops the
 * sweep once stats keep failing and the probe does not answer either, and a sweep
 * takes no new row after SWEEP_TIME_BUDGET_MS, so a black-holed storage endpoint
 * cannot hang the queue and still ends in STORAGE_UNAVAILABLE (#491).
 */

import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { getDb } from '../utils/db.js';
import { StorageNotConfiguredError } from '@bigbluebam/storage';
import { statObject, presignedGetUrl } from '../utils/storage.js';
import {
  STORAGE_CAP_ERROR_THROTTLE_MS,
  STORAGE_DEFER_CAP,
  STORAGE_OUTAGE_RETRY_MS,
  STORAGE_PROBE_KEY,
  STORAGE_RECOVERY_BATCH,
  STORAGE_RECOVERY_CAP,
  STORAGE_RECOVERY_CHECK_MS,
  SWEEP_ERROR_THROTTLE_MS,
  SweepBudget,
  type SweepClock,
  StorageBreaker,
  storageDeferral,
} from '../utils/storage-deferral.js';
import { recordSystemError } from '../utils/record-error.js';

/** Reading an attachment failed because storage is failing (#469); the submission is deferred. */
class StorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export interface BlankFileProcessJobData {
  /** Optional: scope to a single submission for targeted runs. */
  submission_id?: string;
  /** Max rows per sweep. Defaults to 50. */
  limit?: number;
  /**
   * Force every row to succeed regardless of the random failure roll.
   * Useful in tests. Defaults to false.
   */
  forceSuccess?: boolean;
}

interface PendingSubmissionRow {
  id: string;
  attachments: unknown;
  file_processing_attempts?: number | null;
  /** Times the storage cap's recovery already put this submission back to pending (#490). */
  file_processing_recoveries?: number | null;
}

// ---------------------------------------------------------------------------
// Allowed file extension -> MIME type mapping for content-type validation
// ---------------------------------------------------------------------------

const ALLOWED_FILE_TYPES: Record<string, string[]> = {
  // Images
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.heic': ['image/heic'],
  '.heif': ['image/heif'],
  // Documents
  '.pdf': ['application/pdf'],
  '.doc': ['application/msword'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xls': ['application/vnd.ms-excel'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.csv': ['text/csv', 'application/csv'],
  '.txt': ['text/plain'],
  // Archive
  '.zip': ['application/zip'],
};

interface AttachmentDescriptor {
  field_key?: string | null;
  filename?: string | null;
  content_type?: string | null;
  mimetype?: string | null;
  size?: number | null;
  storage_key?: string | null;
}

interface ProcessedFile {
  field_key: string | null;
  filename: string;
  storage_key: string | null;
  /** App-served, org-scoped proxy path; null if the object never landed. */
  url: string | null;
  /** Short-lived presigned direct URL; null if minting failed. */
  download_url: string | null;
  size_bytes: number;
  content_type: string | null;
  scan_result: 'clean' | 'rejected';
  rejection_reason: string | null;
  scanned_at: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Validate + verify a single stored attachment. Stats the MinIO object to
 * confirm it landed, checks the filename extension and declared MIME against
 * the allowlist, and produces the processed-file record (with download URLs).
 */
/** Set when any stat in the sweep came back, so a failed read is known to be row-specific (#485). */
interface StorageSignal {
  answered: boolean;
  /** Stats that came back this sweep; a submission that added one resets the breaker (#491). */
  reads: number;
}

async function processAttachment(
  submissionId: string,
  entry: AttachmentDescriptor,
  idx: number,
  signal: StorageSignal,
): Promise<ProcessedFile> {
  const name = str(entry.filename) ?? `attachment_${idx}`;
  const fieldKey = str(entry.field_key) ?? null;
  const declaredType = str(entry.content_type) ?? str(entry.mimetype) ?? null;
  const storageKey = str(entry.storage_key) ?? null;
  const scannedAt = new Date().toISOString();

  const reject = (reason: string, size = 0): ProcessedFile => ({
    field_key: fieldKey,
    filename: name,
    storage_key: storageKey,
    url: null,
    download_url: null,
    size_bytes: size,
    content_type: declaredType,
    scan_result: 'rejected',
    rejection_reason: reason,
    scanned_at: scannedAt,
  });

  // Extension allowlist check.
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';
  const allowedMimes = ALLOWED_FILE_TYPES[ext];
  if (!allowedMimes) {
    return reject(`Unsupported file extension: ${ext || '(none)'}`);
  }

  // Declared MIME cross-check.
  if (declaredType && !allowedMimes.includes(declaredType.split(';')[0]!.trim().toLowerCase())) {
    return reject(`MIME type mismatch: declared ${declaredType} but extension is ${ext}`);
  }

  // The object must actually exist in storage. A descriptor without a
  // storage_key is metadata-only (legacy / filename-only submissions) and
  // cannot be served — reject it so operators notice the gap.
  if (!storageKey) {
    return reject('No stored object for this attachment (storage_key missing)');
  }

  let stat: Awaited<ReturnType<typeof statObject>>;
  try {
    stat = await statObject(storageKey);
  } catch (err) {
    // Not configured is a sweep-wide configuration error; anything else is storage trouble
    // with no verdict yet, deferred by the sweep (#469, #482).
    if (err instanceof StorageNotConfiguredError) throw err;
    throw new StorageUnavailableError(err instanceof Error ? err.message : String(err));
  }
  signal.answered = true;
  signal.reads += 1;
  if (!stat) {
    return reject(`Stored object not found in storage: ${storageKey}`);
  }

  const downloadUrl = await presignedGetUrl(storageKey);

  return {
    field_key: fieldKey,
    filename: name,
    storage_key: storageKey,
    // App-served, org-scoped proxy path through blank-api. The index lets the
    // route resolve which processed_files entry to stream.
    url: `/blank/api/v1/submissions/${submissionId}/files/${idx}`,
    download_url: downloadUrl,
    size_bytes: stat.size,
    content_type: stat.contentType ?? declaredType ?? allowedMimes[0]!,
    scan_result: 'clean',
    rejection_reason: null,
    scanned_at: scannedAt,
  };
}

async function processAttachments(
  submissionId: string,
  attachments: unknown,
  signal: StorageSignal,
): Promise<{ files: ProcessedFile[]; scanned_at: string; all_clean: boolean }> {
  const scanned_at = new Date().toISOString();
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { files: [], scanned_at, all_clean: true };
  }

  const files: ProcessedFile[] = [];
  for (let idx = 0; idx < attachments.length; idx += 1) {
    files.push(
      await processAttachment(submissionId, attachments[idx] as AttachmentDescriptor, idx, signal),
    );
  }
  const all_clean = files.every((f) => f.scan_result === 'clean');
  return { files, scanned_at, all_clean };
}

async function advanceSubmission(
  row: PendingSubmissionRow,
  _forceSuccess: boolean,
  logger: Logger,
  signal: StorageSignal,
): Promise<'completed' | 'failed'> {
  const db = getDb();

  // A submission's attachments never change after it is stored (blank-api writes them once, at
  // submit), so unlike a Bin asset there is no new version to race (#484). The verdict writes
  // still only advance a row that is pending, so a sweep cannot overwrite a verdict another
  // sweep already wrote.
  const result = await processAttachments(row.id, row.attachments, signal);

  if (!result.all_clean) {
    const rejectedFiles = result.files.filter((f) => f.scan_result === 'rejected');
    const errorMessage = rejectedFiles
      .map((f) => `${f.filename}: ${f.rejection_reason}`)
      .join('; ');

    await db.execute(sql`
      UPDATE blank_submissions
      SET
        file_processing_status = 'failed',
        file_processing_error = ${errorMessage.slice(0, 500)},
        processed_files = ${JSON.stringify(result)}::jsonb
      WHERE id = ${row.id} AND file_processing_status = 'pending'
    `);
    logger.info(
      { submissionId: row.id, rejectedCount: rejectedFiles.length },
      'blank-file-process: files rejected by validation',
    );
    return 'failed';
  }

  await db.execute(sql`
    UPDATE blank_submissions
    SET
      file_processing_status = 'completed',
      file_processing_error = NULL,
      processed_files = ${JSON.stringify(result)}::jsonb
    WHERE id = ${row.id} AND file_processing_status = 'pending'
  `);
  logger.debug(
    { submissionId: row.id, fileCount: result.files.length },
    'blank-file-process: all files validated and verified in storage',
  );
  return 'completed';
}

/** Submissions failed by the storage cap (#485); the cap path writes the attempts it reached.
 *  Inlined as a literal so the planner can use the partial index from migration 0380. */
const CAPPED_BY_STORAGE = sql`file_processing_status = 'failed' AND file_processing_attempts >= ${sql.raw(String(STORAGE_DEFER_CAP))}`;

/**
 * Give submissions the storage cap failed a way back (#485). The submitter is gone, so re-uploading
 * is not an option: every STORAGE_RECOVERY_CHECK_MS a capped submission's objects are stat'ed, and
 * once they all answer it goes back to pending with a fresh set of attempts. One whose objects
 * still do not answer waits for the next check. The check is a stat because processing an
 * attachment is a stat, so the check cannot pass where processing fails (the Bin mismatch of
 * #490); a submission still goes back at most STORAGE_RECOVERY_CAP times. Every stat is bounded by
 * the storage helpers' timeout, and the pass stops when `breaker` finds storage down or the sweep's
 * time budget is spent (#491). Returns how many went back.
 */
async function recoverStorageCappedSubmissions(
  db: ReturnType<typeof getDb>,
  logger: Logger,
  breaker: StorageBreaker,
  sweep: { jobId: string | undefined; budget: SweepBudget },
): Promise<number> {
  const raw = await db.execute(sql`
    SELECT id, attachments FROM blank_submissions
    WHERE ${CAPPED_BY_STORAGE}
      AND file_processing_recoveries < ${STORAGE_RECOVERY_CAP}
      AND (file_processing_next_attempt_at IS NULL OR file_processing_next_attempt_at <= now())
    ORDER BY file_processing_next_attempt_at ASC NULLS FIRST
    LIMIT ${STORAGE_RECOVERY_BATCH}
  `);
  const capped = (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as PendingSubmissionRow[];
  if (capped.length === 0) return 0;
  // Logged before the first storage call, so a stall in this pass shows in the log (#491).
  logger.info(
    { jobId: sweep.jobId, capped: capped.length, elapsed_ms: sweep.budget.elapsed() },
    `blank-file-process: checking ${capped.length} submission(s) the storage cap failed for whether their files answer again`,
  );
  let recovered = 0;
  for (const row of capped) {
    if (sweep.budget.spent()) {
      logger.warn(
        { jobId: sweep.jobId, elapsed_ms: sweep.budget.elapsed() },
        'blank-file-process: the sweep is out of time; the remaining capped submissions are checked next sweep',
      );
      break;
    }
    const keys = (Array.isArray(row.attachments) ? row.attachments : [])
      .map((a) => str((a as AttachmentDescriptor | null)?.storage_key))
      .filter((k): k is string => !!k);
    try {
      for (const key of keys) {
        await statObject(key);
        breaker.succeeded();
      }
    } catch (err) {
      if (err instanceof StorageNotConfiguredError) return recovered;
      const message = err instanceof Error ? err.message : String(err);
      await db.execute(sql`
        UPDATE blank_submissions
           SET file_processing_next_attempt_at = ${new Date(Date.now() + STORAGE_RECOVERY_CHECK_MS).toISOString()}::timestamptz
         WHERE id = ${row.id} AND ${CAPPED_BY_STORAGE}
      `);
      if (await breaker.failed()) {
        logger.error(
          { jobId: sweep.jobId, elapsed_ms: sweep.budget.elapsed(), err: message },
          'blank-file-process: storage does not answer; stopping the check of capped submissions',
        );
        await recordSystemError(db, {
          route: 'blank-file-process',
          errorCode: 'STORAGE_UNAVAILABLE',
          message: `Storage did not answer while Blank submissions that ran out of retries were checked for whether their files answer again: ${message}`,
          payload: { phase: 'recovery', capped: capped.length },
          throttleMs: SWEEP_ERROR_THROTTLE_MS,
        });
        break;
      }
      continue;
    }
    const back = await db.execute(sql`
      UPDATE blank_submissions
         SET file_processing_status = 'pending', file_processing_error = NULL,
             file_processing_attempts = 0, file_processing_next_attempt_at = NULL,
             file_processing_recoveries = file_processing_recoveries + 1
       WHERE id = ${row.id} AND ${CAPPED_BY_STORAGE} AND file_processing_recoveries < ${STORAGE_RECOVERY_CAP}
       RETURNING id
    `);
    recovered += (Array.isArray(back) ? back : ((back as { rows?: unknown[] }).rows ?? [])).length;
  }
  if (recovered > 0) {
    logger.info({ recovered }, 'blank-file-process: storage answers again; capped submissions are back in the queue');
  }
  return recovered;
}

export async function processBlankFileProcessJob(
  job: Job<BlankFileProcessJobData>,
  logger: Logger,
  opts: { clock?: SweepClock } = {},
): Promise<void> {
  const { submission_id, limit, forceSuccess } = job.data ?? {};
  const cap = limit ?? 50;
  const db = getDb();
  // The sweep's time budget, on an injectable clock so a test can spend it exactly (#495).
  const budget = new SweepBudget(opts.clock);
  // One breaker for the whole sweep: it stops the recovery pass and the checks once storage does
  // not answer at all, and its last probe result feeds the charge decision below (#491).
  const breaker = new StorageBreaker(() => statObject(STORAGE_PROBE_KEY));
  // A sweep (not a targeted run) first gives submissions the storage cap failed a way back (#485).
  if (!submission_id) await recoverStorageCappedSubmissions(db, logger, breaker, { jobId: job.id, budget });

  let rows: PendingSubmissionRow[];
  if (submission_id) {
    const rowsRaw = await db.execute(sql`
      SELECT id, attachments, file_processing_attempts, file_processing_recoveries FROM blank_submissions
      WHERE id = ${submission_id} AND file_processing_status = 'pending'
      LIMIT 1
    `);
    rows = (
      Array.isArray(rowsRaw) ? rowsRaw : ((rowsRaw as { rows?: unknown[] }).rows ?? [])
    ) as PendingSubmissionRow[];
  } else {
    // Rows whose backoff has passed, fewest deferrals first, so submissions that keep failing
    // never sit ahead of new ones (#482).
    const rowsRaw = await db.execute(sql`
      SELECT id, attachments, file_processing_attempts, file_processing_recoveries FROM blank_submissions
      WHERE file_processing_status = 'pending'
        AND (file_processing_next_attempt_at IS NULL OR file_processing_next_attempt_at <= now())
      ORDER BY file_processing_attempts ASC, submitted_at ASC
      LIMIT ${cap}
    `);
    rows = (
      Array.isArray(rowsRaw) ? rowsRaw : ((rowsRaw as { rows?: unknown[] }).rows ?? [])
    ) as PendingSubmissionRow[];
  }

  if (rows.length === 0) {
    logger.debug('blank-file-process: no pending submissions');
    return;
  }

  logger.info(
    { jobId: job.id, candidates: rows.length, elapsed_ms: budget.elapsed() },
    'blank-file-process: sweep start',
  );

  let processed = 0;
  let failed = 0;
  let deferred = 0;
  let waitingOnOutage = 0;
  let lastStorageError: string | null = null;
  // Rows whose stat failed; charged or not once the sweep knows whether storage answered (#485).
  const storageFailures: Array<{ row: PendingSubmissionRow; message: string }> = [];
  const signal: StorageSignal = { answered: false, reads: 0 };
  // The recovery pass may already have found that storage does not answer at all (#491); then no
  // submission is read this sweep, and every one waits for storage uncharged.
  let stoppedForOutage = breaker.storageAnswered === false;
  // Submissions this sweep did not try because storage is down; they wait like the failed ones.
  let notReached: PendingSubmissionRow[] = [];
  let outOfTime = 0;
  for (const [i, row] of rows.entries()) {
    if (stoppedForOutage) {
      notReached = rows.slice(i);
      break;
    }
    if (budget.spent()) {
      // Untouched: the next sweep picks them up as usual.
      outOfTime = rows.length - i;
      logger.warn(
        { jobId: job.id, done: i, candidates: rows.length, elapsed_ms: budget.elapsed() },
        'blank-file-process: the sweep is out of time; the remaining submissions are checked next sweep',
      );
      break;
    }
    const readsBefore = signal.reads;
    try {
      const outcome = await advanceSubmission(row, forceSuccess ?? false, logger, signal);
      if (outcome === 'completed') processed += 1;
      else failed += 1;
      if (signal.reads > readsBefore) breaker.succeeded();
    } catch (err) {
      if (err instanceof StorageNotConfiguredError) {
        // A configuration error, not the submission's fault: no attempt is counted, and the
        // operator is told instead of every row waiting silently (#482).
        logger.error(
          { jobId: job.id, candidates: rows.length },
          'blank-file-process: storage is not configured on the worker (S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY); no attachment can be checked',
        );
        await recordSystemError(db, {
          route: 'blank-file-process',
          errorCode: 'STORAGE_NOT_CONFIGURED',
          message: `Blank form attachments cannot be processed: ${err.message}. ${rows.length} submission(s) are waiting.`,
          payload: { pending: rows.length },
          throttleMs: SWEEP_ERROR_THROTTLE_MS,
        });
        return;
      }
      if (err instanceof StorageUnavailableError) {
        lastStorageError = err.message;
        storageFailures.push({ row, message: err.message });
        if (await breaker.failed()) {
          stoppedForOutage = true;
          logger.error(
            { jobId: job.id, done: i + 1, candidates: rows.length, elapsed_ms: budget.elapsed(), err: err.message },
            'blank-file-process: reads keep failing and the storage probe does not answer; storage is down, so the sweep stops reading',
          );
        }
        continue;
      }
      failed += 1;
      logger.error(
        {
          submissionId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'blank-file-process: unexpected error',
      );
    }
  }

  // A failed stat counts against a submission only when storage answered this sweep: another
  // stat came back, or the probe did. Otherwise storage is down for everyone, and an outage longer
  // than the cap must not fail every pending submission for good (#485). When the breaker stopped
  // the sweep its probe has just failed, so nothing is charged (#491); when it probed and storage
  // answered, that answer stands in for a second probe.
  const storageUp =
    !stoppedForOutage &&
    storageFailures.length > 0 &&
    (breaker.storageAnswered ?? (signal.answered || (await breaker.probeNow())));
  const waitForStorage = async (row: PendingSubmissionRow) => {
    waitingOnOutage += 1;
    await db.execute(sql`
      UPDATE blank_submissions
         SET file_processing_next_attempt_at = ${new Date(Date.now() + STORAGE_OUTAGE_RETRY_MS).toISOString()}::timestamptz
       WHERE id = ${row.id} AND file_processing_status = 'pending'
    `);
  };
  for (const row of notReached) await waitForStorage(row);
  for (const { row, message } of storageFailures) {
    if (!storageUp) {
      await waitForStorage(row);
      continue;
    }
    const next = storageDeferral(Number(row.file_processing_attempts ?? 0));
    if (next.kind === 'defer') {
      deferred += 1;
      await db.execute(sql`
        UPDATE blank_submissions
           SET file_processing_attempts = ${next.attempts}, file_processing_next_attempt_at = ${next.nextAttemptAt.toISOString()}::timestamptz
         WHERE id = ${row.id} AND file_processing_status = 'pending'
      `);
      logger.warn(
        { submissionId: row.id, attempts: next.attempts, nextAttemptAt: next.nextAttemptAt, err: message },
        'blank-file-process: this submission could not be read while storage answered; leaving it pending and trying it again later',
      );
      continue;
    }
    failed += 1;
    // The recovery pass puts a capped submission back at most STORAGE_RECOVERY_CAP times (#490).
    const willRecheck = Number(row.file_processing_recoveries ?? 0) < STORAGE_RECOVERY_CAP;
    // The submission's owners read file_processing_error, so it says what happened in plain words;
    // the storage error text goes to the log and the System Console only.
    const reason = willRecheck
      ? `The uploaded files could not be read from storage after ${STORAGE_DEFER_CAP} attempts over several hours. They will be checked again automatically.`
      : `The uploaded files could not be read from storage after ${STORAGE_DEFER_CAP} attempts over several hours, and repeated checks did not help. They will not be checked again automatically.`;
    await db.execute(sql`
      UPDATE blank_submissions
         SET file_processing_status = 'failed',
             file_processing_error = ${reason},
             file_processing_attempts = ${next.attempts},
             file_processing_next_attempt_at = ${new Date(Date.now() + STORAGE_RECOVERY_CHECK_MS).toISOString()}::timestamptz
       WHERE id = ${row.id} AND file_processing_status = 'pending'
    `);
    // Throttled per submission while the recovery pass will look at it again (#490), so a
    // submission that is put back and capped again adds no new row each cycle; the last cap,
    // after which nothing checks it, is always written.
    await recordSystemError(db, {
      route: 'blank-file-process',
      errorCode: 'BLANK_STORAGE_RETRIES_EXHAUSTED',
      message: willRecheck
        ? `Storage could not be read for this submission's files after ${STORAGE_DEFER_CAP} attempts over several hours; they are checked again hourly: ${message}`
        : `Storage could not be read for this submission's files after ${STORAGE_DEFER_CAP} attempts over several hours, and it was already put back for another try ${STORAGE_RECOVERY_CAP} times, so it is no longer checked automatically: ${message}`,
      payload: {
        submission_id: row.id,
        attempts: next.attempts,
        recoveries: Number(row.file_processing_recoveries ?? 0),
      },
      ...(willRecheck ? { throttleMs: STORAGE_CAP_ERROR_THROTTLE_MS, throttleByPayloadKey: 'submission_id' } : {}),
    });
    logger.error(
      { submissionId: row.id, attempts: next.attempts, err: message },
      'blank-file-process: storage stayed unreadable for this submission; marking it failed',
    );
  }

  if (waitingOnOutage > 0) {
    logger.error(
      { jobId: job.id, waiting: waitingOnOutage, err: lastStorageError },
      'blank-file-process: storage did not answer this sweep; no attempt is counted and the submissions wait for storage to come back',
    );
    await recordSystemError(db, {
      route: 'blank-file-process',
      errorCode: 'STORAGE_UNAVAILABLE',
      message: `Storage did not answer this sweep, so ${waitingOnOutage} Blank submission(s) wait for their files to be checked without using up their retries: ${lastStorageError ?? 'storage error'}`,
      payload: { waiting: waitingOnOutage, not_tried: notReached.length, candidates: rows.length },
      throttleMs: SWEEP_ERROR_THROTTLE_MS,
    });
  }

  if (deferred > 0) {
    // A lasting outage shows on the System Console, not only in the worker's log (#482).
    await recordSystemError(db, {
      route: 'blank-file-process',
      errorCode: 'BLANK_STORAGE_DEFERRED',
      message: `${deferred} Blank submission(s) could not have their files read from storage and wait for a later sweep: ${lastStorageError ?? 'storage error'}`,
      payload: { deferred, candidates: rows.length },
      throttleMs: SWEEP_ERROR_THROTTLE_MS,
    });
  }

  logger.info(
    {
      jobId: job.id,
      candidates: rows.length,
      processed,
      failed,
      deferred,
      waitingOnOutage,
      outOfTime,
      elapsed_ms: budget.elapsed(),
    },
    'blank-file-process: sweep complete',
  );
}
