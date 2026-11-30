/**
 * Bin AV-scan sweep (Bin master §9.3).
 *
 * Bin is the suite's first real virus scanner. On upload completion bin-api
 * inserts/advances an asset with `scan_status='pending'`; serving is gated until
 * a scan flips it to `clean` (or `skipped`). This job is that scanner.
 *
 * It runs as a sweep (mirrors blank-file-process): every minute it claims a
 * batch of `pending` assets, fetches the active version's bytes, scans them, and
 * writes the verdict back to `bin_assets.scan_status`. It can also be invoked
 * with `{ asset_id }` to scan one asset immediately.
 *
 * Scan modes (env `BIN_AV_SCAN_MODE`):
 *   - `eicar`  (default) — dependency-free signature scan. Flags the standard
 *                EICAR test string as `infected`, otherwise marks `clean`. Keeps
 *                the pipeline autonomous on a bare stack and makes both gates
 *                testable with synthetic data.
 *   - `clamav` — streams the object to a clamd INSTREAM endpoint
 *                (CLAMAV_HOST:CLAMAV_PORT). FOUND -> infected, OK -> clean.
 *   - `off`    — marks every object `skipped` (no inspection).
 *
 * Any fetch/scan failure marks the asset `error` so an operator notices; the
 * asset stays unservable (only clean/skipped are served). Storage trouble while
 * reading the bytes (an outage, not a missing object) is not a verdict: the asset
 * stays `pending` and a later sweep scans it again (#469). That deferral is
 * bounded (#482): each one counts on the row (scan_attempts) and pushes the next
 * try out on a backoff (scan_next_attempt_at); the sweep picks rows whose time has
 * come, fewest deferrals first, so stuck rows never starve new uploads; and at
 * STORAGE_DEFER_CAP the asset is marked `error` with a system_errors row. A worker
 * with no storage settings records STORAGE_NOT_CONFIGURED instead of deferring
 * every row silently, and a sweep that deferred rows records AV_STORAGE_DEFERRED
 * (both at most hourly). A read failure is charged only when storage answered in
 * that sweep (#485); when it answered for no asset, every failed asset waits
 * uncharged and the sweep records STORAGE_UNAVAILABLE. Assets the cap failed are
 * checked hourly and go back to pending once the first byte of their object reads,
 * at most STORAGE_RECOVERY_CAP times per upload (#490). Every storage read is
 * bounded by the worker storage helpers' timeout, a breaker stops the sweep once
 * reads keep failing and the probe does not answer either, and a sweep takes no new
 * row after SWEEP_TIME_BUDGET_MS, so a black-holed storage endpoint cannot hang the
 * queue's slots and still ends in STORAGE_UNAVAILABLE (#491).
 */

import net from 'node:net';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import type { BinScanStatus } from '@bigbluebam/shared';
import type { Env } from '../env.js';
import { getDb } from '../utils/db.js';
import { StorageNotConfiguredError } from '@bigbluebam/storage';
import { getObjectBuffer, readFirstByte, statObject } from '../utils/storage.js';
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
import { resolveAvConfig, type ResolvedAvConfig } from '../utils/av-config.js';

export interface BinAvScanJobData {
  /** Scan a single asset immediately instead of sweeping. */
  asset_id?: string;
  /** Max assets per sweep. Defaults to 50. */
  limit?: number;
}

/** A scan's outcome: any Bin scan status except `pending` (#497, from the one shared list). */
type ScanVerdict = Exclude<BinScanStatus, 'pending'>;

/** A scan result plus, when the verdict is 'error', a machine code + human
 *  message so the sweep can record a SuperUser-visible system_errors row. */
interface ScanResult {
  verdict: ScanVerdict;
  errorCode?: string;
  message?: string;
}

interface PendingAssetRow {
  id: string;
  object_key: string;
  current_version_id?: string | null;
  scan_attempts?: number | null;
  /** Times the storage cap's recovery already put this asset back to pending (#490). */
  scan_recoveries?: number | null;
}

/**
 * The row is still pending AND still holds the bytes this sweep read (#484). A new version
 * (bin-api completeVersion / uploadVersionBytes) also sets scan_status = 'pending', so a guard on
 * the status alone let an old file's `clean` verdict land on the new, unscanned upload, and an old
 * file's deferral or capped `error` land on the new row. Every worker write to a scanned row is a
 * compare-and-set on the object key and version it read.
 */
function sameBytesStillPending(asset: PendingAssetRow) {
  return sql`id = ${asset.id} AND scan_status = 'pending'
    AND object_key = ${asset.object_key}
    AND current_version_id IS NOT DISTINCT FROM ${asset.current_version_id ?? null}`;
}

// The EICAR anti-virus test file — a harmless 68-byte string every scanner is
// required to detect. Split so this source file is not itself flagged.
const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}' + '$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

/** Stream a buffer to clamd via the INSTREAM protocol. Resolves to a verdict. */
function clamavScan(host: string, port: number, body: Buffer): Promise<ScanVerdict> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let response = '';
    let settled = false;
    const done = (v: ScanVerdict) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(30_000);
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      // Chunk the payload as [4-byte BE length][bytes], then a zero-length
      // terminator. 64KB chunks stay well under clamd's StreamMaxLength tuning.
      const CHUNK = 64 * 1024;
      for (let off = 0; off < body.length; off += CHUNK) {
        const slice = body.subarray(off, Math.min(off + CHUNK, body.length));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(slice.length, 0);
        socket.write(header);
        socket.write(slice);
      }
      const terminator = Buffer.alloc(4);
      terminator.writeUInt32BE(0, 0);
      socket.write(terminator);
    });
    socket.on('data', (d) => {
      response += d.toString('utf8');
    });
    socket.on('end', () => {
      // "stream: OK" => clean; "... FOUND" => infected; anything else => error.
      if (/\bOK\b/.test(response) && !/FOUND/.test(response)) return done('clean');
      if (/FOUND/.test(response)) return done('infected');
      done('error');
    });
    socket.on('timeout', () => done('error'));
    socket.on('error', () => done('error'));
  });
}

/** Reading the bytes failed because storage is failing (#469); the asset is left pending. */
class StorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

async function scanAsset(
  asset: PendingAssetRow,
  cfg: ResolvedAvConfig,
  logger: Logger,
): Promise<ScanResult> {
  if (cfg.mode === 'off') return { verdict: 'skipped' };

  let body: Buffer | null;
  try {
    body = await getObjectBuffer(asset.object_key);
  } catch (err) {
    // No storage settings on the worker is a configuration error for the whole sweep (#482).
    if (err instanceof StorageNotConfiguredError) throw err;
    // #469: storage is failing, not the object missing. No verdict yet; a later sweep retries it.
    throw new StorageUnavailableError(err instanceof Error ? err.message : String(err));
  }
  if (!body) {
    logger.warn({ assetId: asset.id, key: asset.object_key }, 'bin-av-scan: object not readable');
    return {
      verdict: 'error',
      errorCode: 'AV_OBJECT_UNREADABLE',
      message: `Object not readable from storage: ${asset.object_key}`,
    };
  }

  if (cfg.mode === 'clamav') {
    const host = cfg.clamavHost;
    if (!host) {
      logger.error({ assetId: asset.id }, 'bin-av-scan: clamav mode but CLAMAV_HOST unset');
      return {
        verdict: 'error',
        errorCode: 'AV_CONFIG_MISSING',
        message: 'clamav scan mode is selected but no clamav host is configured',
      };
    }
    const verdict = await clamavScan(host, cfg.clamavPort, body);
    if (verdict === 'error') {
      return {
        verdict: 'error',
        errorCode: 'AV_CLAMAV_UNREACHABLE',
        message: `clamd at ${host}:${cfg.clamavPort} did not return a usable verdict (connection/timeout)`,
      };
    }
    return { verdict };
  }

  // eicar (default): dependency-free signature scan.
  return { verdict: body.includes(EICAR_SIGNATURE) ? 'infected' : 'clean' };
}

/** Whether the recovery pass will still put this asset back after a storage cap (#490). */
const recoveriesLeft = (asset: PendingAssetRow): boolean => Number(asset.scan_recoveries ?? 0) < STORAGE_RECOVERY_CAP;

/**
 * Assets marked `error` by the storage cap (#485). The cap path writes scan_attempts =
 * STORAGE_DEFER_CAP; rows capped before #485 kept the last deferral's count, one less. Inlined as
 * a literal so the planner can use the partial index from migration 0380, whose predicate it
 * must match.
 */
const CAPPED_BY_STORAGE = sql`scan_status = 'error' AND scan_attempts >= ${sql.raw(String(STORAGE_DEFER_CAP - 1))}`;

/**
 * Give assets the storage cap failed a way back (#485). Every STORAGE_RECOVERY_CHECK_MS a capped
 * asset's object is checked with a read of its first byte, the same kind of read the scan needs (a
 * stat passed for objects whose GET keeps failing, #490); once it reads, the asset goes back to
 * pending with a fresh set of attempts and the sweep scans it. An object that still does not read
 * waits for the next check, and an asset goes back at most STORAGE_RECOVERY_CAP times, so one that
 * can never be read is not rescanned in a loop. Every read is bounded by the storage helpers'
 * timeout, and the pass stops when `breaker` finds storage down or the sweep's time budget is
 * spent (#491). Returns how many went back.
 */
async function recoverStorageCappedAssets(
  db: ReturnType<typeof getDb>,
  logger: Logger,
  breaker: StorageBreaker,
  sweep: { jobId: string | undefined; budget: SweepBudget },
): Promise<number> {
  const capped = rows<PendingAssetRow>(
    await db.execute(sql`
      SELECT id, object_key, current_version_id, scan_attempts FROM bin_assets
      WHERE ${CAPPED_BY_STORAGE} AND object_key <> ''
        AND scan_recoveries < ${STORAGE_RECOVERY_CAP}
        AND (scan_next_attempt_at IS NULL OR scan_next_attempt_at <= now())
      ORDER BY scan_next_attempt_at ASC NULLS FIRST
      LIMIT ${STORAGE_RECOVERY_BATCH}
    `),
  );
  if (capped.length === 0) return 0;
  // Logged before the first storage call, so a stall in this pass shows in the log (#491).
  logger.info(
    { jobId: sweep.jobId, capped: capped.length, elapsed_ms: sweep.budget.elapsed() },
    `bin-av-scan: checking ${capped.length} asset(s) the storage cap failed for whether their files read again`,
  );
  let recovered = 0;
  let lastError: string | null = null;
  for (const asset of capped) {
    if (sweep.budget.spent()) {
      logger.warn(
        { jobId: sweep.jobId, elapsed_ms: sweep.budget.elapsed() },
        'bin-av-scan: the sweep is out of time; the remaining capped assets are checked next sweep',
      );
      break;
    }
    const sameBytesCapped = sql`id = ${asset.id} AND ${CAPPED_BY_STORAGE}
      AND object_key = ${asset.object_key}
      AND current_version_id IS NOT DISTINCT FROM ${asset.current_version_id ?? null}`;
    try {
      await readFirstByte(asset.object_key);
      breaker.succeeded();
    } catch (err) {
      if (err instanceof StorageNotConfiguredError) return recovered;
      lastError = err instanceof Error ? err.message : String(err);
      await db.execute(sql`
        UPDATE bin_assets
           SET scan_next_attempt_at = ${new Date(Date.now() + STORAGE_RECOVERY_CHECK_MS).toISOString()}::timestamptz
         WHERE ${sameBytesCapped}
      `);
      if (await breaker.failed()) {
        logger.error(
          { jobId: sweep.jobId, elapsed_ms: sweep.budget.elapsed(), err: lastError },
          'bin-av-scan: storage does not answer; stopping the check of capped assets',
        );
        await recordSystemError(db, {
          route: 'bin-av-scan',
          errorCode: 'STORAGE_UNAVAILABLE',
          message: `Storage did not answer while Bin uploads that ran out of retries were checked for whether they read again: ${lastError}`,
          payload: { phase: 'recovery', capped: capped.length },
          throttleMs: SWEEP_ERROR_THROTTLE_MS,
        });
        break;
      }
      continue;
    }
    const back = rows<{ id: string }>(
      await db.execute(sql`
        UPDATE bin_assets
           SET scan_status = 'pending', scan_attempts = 0, scan_next_attempt_at = NULL,
               scan_recoveries = scan_recoveries + 1
         WHERE ${sameBytesCapped} AND scan_recoveries < ${STORAGE_RECOVERY_CAP}
         RETURNING id
      `),
    );
    recovered += back.length;
  }
  if (recovered > 0) {
    logger.info({ recovered }, 'bin-av-scan: storage answers again; capped assets are back in the scan queue');
  }
  return recovered;
}

export async function processBinAvScanJob(
  job: Job<BinAvScanJobData>,
  env: Env,
  logger: Logger,
  opts: { clock?: SweepClock } = {},
): Promise<void> {
  const db = getDb();
  // The sweep's time budget, on an injectable clock so a test can spend it exactly (#495).
  const budget = new SweepBudget(opts.clock);
  // One breaker for the whole sweep: it stops the recovery pass and the scans once storage does
  // not answer at all, and its last probe result feeds the charge decision below (#491).
  const breaker = new StorageBreaker(() => statObject(STORAGE_PROBE_KEY));
  // A sweep (not a targeted run) first gives assets the storage cap failed a way back (#485).
  if (!job.data?.asset_id) await recoverStorageCappedAssets(db, logger, breaker, { jobId: job.id, budget });
  const { asset_id, limit } = job.data ?? {};
  const cap = limit ?? 50;

  // A targeted run scans its asset now; the sweep takes rows whose backoff has passed, fewest
  // deferrals first, so rows that keep failing never sit ahead of new uploads (#482).
  const raw = asset_id
    ? await db.execute(sql`
        SELECT id, object_key, current_version_id, scan_attempts, scan_recoveries FROM bin_assets
        WHERE id = ${asset_id} AND scan_status = 'pending' AND object_key <> ''
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT id, object_key, current_version_id, scan_attempts, scan_recoveries FROM bin_assets
        WHERE scan_status = 'pending' AND object_key <> ''
          AND (scan_next_attempt_at IS NULL OR scan_next_attempt_at <= now())
        ORDER BY scan_attempts ASC, created_at ASC
        LIMIT ${cap}
      `);

  const pending = rows<PendingAssetRow>(raw);
  if (pending.length === 0) {
    logger.debug('bin-av-scan: no pending assets');
    return;
  }

  const cfg = await resolveAvConfig(env);

  logger.info(
    { jobId: job.id, candidates: pending.length, mode: cfg.mode, elapsed_ms: budget.elapsed() },
    'bin-av-scan: sweep start',
  );

  let clean = 0;
  let infected = 0;
  let errored = 0;
  let deferred = 0;
  let waitingOnOutage = 0;
  let superseded = 0;
  let lastStorageError: string | null = null;
  // Rows whose read failed; charged or not once the sweep knows whether storage answered (#485).
  const storageFailures: Array<{ asset: PendingAssetRow; message: string }> = [];
  let storageAnswered = false;

  /** Write a verdict onto the bytes that were scanned and record an error verdict (#484). */
  const writeVerdict = async (asset: PendingAssetRow, result: ScanResult, capped = false): Promise<void> => {
    const verdict = result.verdict;
    // Only the bytes that were scanned get the verdict (#484): if a new version replaced them
    // while the scan ran, the new upload stays pending for its own scan. A storage-cap verdict
    // also records the cap and when to check the object again (#485). Migration 0382's trigger
    // copies the verdict onto the version row this CAS names (current_version_id), in the same
    // statement, so the verdict stays with these exact bytes after the asset moves on (#493).
    const capColumns = capped
      ? sql`, scan_attempts = ${STORAGE_DEFER_CAP}, scan_next_attempt_at = ${new Date(Date.now() + STORAGE_RECOVERY_CHECK_MS).toISOString()}::timestamptz`
      : sql``;
    const written = rows<{ id: string }>(
      await db.execute(sql`
        UPDATE bin_assets SET scan_status = ${verdict}${capColumns}
        WHERE ${sameBytesStillPending(asset)}
        RETURNING id
      `),
    );
    if (written.length === 0) {
      superseded += 1;
      logger.info(
        { assetId: asset.id, key: asset.object_key, verdict },
        'bin-av-scan: the asset changed while it was scanned; discarding this verdict and leaving the new bytes pending',
      );
      return;
    }
    if (verdict === 'infected') infected += 1;
    else if (verdict === 'error') {
      errored += 1;
      // A per-asset verdict (the queue's 'failed' listener only fires on a thrown job) is always
      // written, with one exception (#490): a storage-cap verdict the recovery pass will look at
      // again is throttled per asset, so an asset that is put back and capped again adds no new
      // row each cycle. The last cap, after which nothing checks the asset, is always written.
      const throttleCap = capped && recoveriesLeft(asset);
      await recordSystemError(db, {
        route: 'bin-av-scan',
        errorCode: result.errorCode ?? 'AV_SCAN_ERROR',
        message: result.message ?? 'AV scan failed',
        payload: {
          asset_id: asset.id,
          object_key: asset.object_key,
          mode: cfg.mode,
          ...(capped ? { recoveries: Number(asset.scan_recoveries ?? 0) } : {}),
        },
        ...(throttleCap ? { throttleMs: STORAGE_CAP_ERROR_THROTTLE_MS, throttleByPayloadKey: 'asset_id' } : {}),
      });
    } else clean += 1;
  };

  // The recovery pass may already have found that storage does not answer at all (#491); then no
  // asset is read this sweep, and every one waits for storage uncharged.
  let stoppedForOutage = breaker.storageAnswered === false;
  // Assets this sweep did not try because storage is down; they wait like the failed ones.
  let notReached: PendingAssetRow[] = [];
  let outOfTime = 0;
  for (const [i, asset] of pending.entries()) {
    if (stoppedForOutage) {
      notReached = pending.slice(i);
      break;
    }
    if (budget.spent()) {
      // Untouched: the next sweep picks them up as usual.
      outOfTime = pending.length - i;
      logger.warn(
        { jobId: job.id, done: i, candidates: pending.length, elapsed_ms: budget.elapsed() },
        'bin-av-scan: the sweep is out of time; the remaining assets are scanned next sweep',
      );
      break;
    }
    let result: ScanResult;
    try {
      result = await scanAsset(asset, cfg, logger);
      if (cfg.mode !== 'off') {
        storageAnswered = true;
        breaker.succeeded();
      }
    } catch (err) {
      if (err instanceof StorageNotConfiguredError) {
        // Every remaining asset needs the same missing storage. Not the assets' fault, so no
        // attempt is counted; the operator is told instead of each row waiting silently.
        logger.error(
          { jobId: job.id, candidates: pending.length },
          'bin-av-scan: storage is not configured on the worker (S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY); no asset can be scanned',
        );
        await recordSystemError(db, {
          route: 'bin-av-scan',
          errorCode: 'STORAGE_NOT_CONFIGURED',
          message: `Bin uploads cannot be virus-scanned: ${err.message}. ${pending.length} asset(s) are waiting.`,
          payload: { pending: pending.length, mode: cfg.mode },
          throttleMs: SWEEP_ERROR_THROTTLE_MS,
        });
        return;
      }
      if (err instanceof StorageUnavailableError) {
        lastStorageError = err.message;
        storageFailures.push({ asset, message: err.message });
        if (await breaker.failed()) {
          stoppedForOutage = true;
          logger.error(
            { jobId: job.id, done: i + 1, candidates: pending.length, elapsed_ms: budget.elapsed(), err: err.message },
            'bin-av-scan: reads keep failing and the storage probe does not answer; storage is down, so the sweep stops reading',
          );
        }
        continue;
      }
      result = {
        verdict: 'error',
        errorCode: 'AV_SCAN_THREW',
        message: err instanceof Error ? err.message : String(err),
      };
      logger.error(
        { assetId: asset.id, err: err instanceof Error ? err.message : String(err) },
        'bin-av-scan: scan threw',
      );
    }
    await writeVerdict(asset, result);
  }

  // A failed read counts against a row only when storage answered this sweep: another row read,
  // or the probe stat came back. Otherwise storage is down for everyone, and an outage longer than
  // the cap must not fail every pending upload for good (#485). When the breaker stopped the sweep
  // its probe has just failed, so nothing is charged (#491); when it probed and storage answered,
  // that answer stands in for a second probe.
  const storageUp =
    !stoppedForOutage &&
    storageFailures.length > 0 &&
    (breaker.storageAnswered ?? (storageAnswered || (await breaker.probeNow())));
  const waitForStorage = async (asset: PendingAssetRow) => {
    waitingOnOutage += 1;
    // No attempt is charged. A new version uploaded meanwhile is left alone (#484).
    await db.execute(sql`
      UPDATE bin_assets
         SET scan_next_attempt_at = ${new Date(Date.now() + STORAGE_OUTAGE_RETRY_MS).toISOString()}::timestamptz
       WHERE ${sameBytesStillPending(asset)}
    `);
  };
  for (const asset of notReached) await waitForStorage(asset);
  for (const { asset, message } of storageFailures) {
    if (!storageUp) {
      await waitForStorage(asset);
      continue;
    }
    const next = storageDeferral(Number(asset.scan_attempts ?? 0));
    if (next.kind === 'defer') {
      deferred += 1;
      // A new version uploaded meanwhile keeps its fresh attempts and no backoff (#484).
      await db.execute(sql`
        UPDATE bin_assets
           SET scan_attempts = ${next.attempts}, scan_next_attempt_at = ${next.nextAttemptAt.toISOString()}::timestamptz
         WHERE ${sameBytesStillPending(asset)}
      `);
      logger.warn(
        { assetId: asset.id, key: asset.object_key, attempts: next.attempts, nextAttemptAt: next.nextAttemptAt, err: message },
        'bin-av-scan: this asset could not be read while storage answered; leaving it pending and trying it again later',
      );
      continue;
    }
    logger.error(
      { assetId: asset.id, key: asset.object_key, attempts: next.attempts, err: message },
      'bin-av-scan: storage stayed unreadable for this asset; marking it error',
    );
    await writeVerdict(
      asset,
      {
        verdict: 'error',
        errorCode: 'AV_STORAGE_RETRIES_EXHAUSTED',
        message: recoveriesLeft(asset)
          ? `Storage could not be read for this file after ${STORAGE_DEFER_CAP} attempts over several hours; it is checked again hourly: ${message}`
          : `Storage could not be read for this file after ${STORAGE_DEFER_CAP} attempts over several hours, and it was already put back for another try ${STORAGE_RECOVERY_CAP} times, so it is no longer checked automatically; uploading the file again starts a new scan: ${message}`,
      },
      true,
    );
  }

  if (waitingOnOutage > 0) {
    logger.error(
      { jobId: job.id, waiting: waitingOnOutage, err: lastStorageError },
      'bin-av-scan: storage did not answer this sweep; no attempt is counted and the assets wait for storage to come back',
    );
    await recordSystemError(db, {
      route: 'bin-av-scan',
      errorCode: 'STORAGE_UNAVAILABLE',
      message: `Storage did not answer this sweep, so ${waitingOnOutage} Bin upload(s) wait for their virus scan without using up their retries: ${lastStorageError ?? 'storage error'}`,
      payload: { waiting: waitingOnOutage, not_tried: notReached.length, candidates: pending.length, mode: cfg.mode },
      throttleMs: SWEEP_ERROR_THROTTLE_MS,
    });
  }

  if (deferred > 0) {
    // A lasting outage shows on the System Console, not only in the worker's log (#482).
    await recordSystemError(db, {
      route: 'bin-av-scan',
      errorCode: 'AV_STORAGE_DEFERRED',
      message: `${deferred} Bin upload(s) could not be read from storage for their virus scan and wait for a later sweep: ${lastStorageError ?? 'storage error'}`,
      payload: { deferred, candidates: pending.length, mode: cfg.mode },
      throttleMs: SWEEP_ERROR_THROTTLE_MS,
    });
  }

  logger.info(
    {
      jobId: job.id,
      candidates: pending.length,
      clean,
      infected,
      errored,
      deferred,
      waitingOnOutage,
      superseded,
      outOfTime,
      elapsed_ms: budget.elapsed(),
    },
    'bin-av-scan: sweep complete',
  );
}
