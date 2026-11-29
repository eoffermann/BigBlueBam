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
 * (both at most hourly).
 */

import net from 'node:net';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import type { Env } from '../env.js';
import { getDb } from '../utils/db.js';
import { StorageNotConfiguredError } from '@bigbluebam/storage';
import { getObjectBuffer } from '../utils/storage.js';
import { STORAGE_DEFER_CAP, SWEEP_ERROR_THROTTLE_MS, storageDeferral } from '../utils/storage-deferral.js';
import { recordSystemError } from '../utils/record-error.js';
import { resolveAvConfig, type ResolvedAvConfig } from '../utils/av-config.js';

export interface BinAvScanJobData {
  /** Scan a single asset immediately instead of sweeping. */
  asset_id?: string;
  /** Max assets per sweep. Defaults to 50. */
  limit?: number;
}

type ScanVerdict = 'clean' | 'infected' | 'skipped' | 'error';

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

export async function processBinAvScanJob(
  job: Job<BinAvScanJobData>,
  env: Env,
  logger: Logger,
): Promise<void> {
  const db = getDb();
  const { asset_id, limit } = job.data ?? {};
  const cap = limit ?? 50;

  // A targeted run scans its asset now; the sweep takes rows whose backoff has passed, fewest
  // deferrals first, so rows that keep failing never sit ahead of new uploads (#482).
  const raw = asset_id
    ? await db.execute(sql`
        SELECT id, object_key, current_version_id, scan_attempts FROM bin_assets
        WHERE id = ${asset_id} AND scan_status = 'pending' AND object_key <> ''
        LIMIT 1
      `)
    : await db.execute(sql`
        SELECT id, object_key, current_version_id, scan_attempts FROM bin_assets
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

  logger.info({ jobId: job.id, candidates: pending.length, mode: cfg.mode }, 'bin-av-scan: sweep start');

  let clean = 0;
  let infected = 0;
  let errored = 0;
  let deferred = 0;
  let superseded = 0;
  let lastStorageError: string | null = null;
  for (const asset of pending) {
    let result: ScanResult;
    try {
      result = await scanAsset(asset, cfg, logger);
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
            { assetId: asset.id, key: asset.object_key, attempts: next.attempts, nextAttemptAt: next.nextAttemptAt, err: err.message },
            'bin-av-scan: storage unavailable; leaving the asset pending and trying it again later',
          );
          continue;
        }
        logger.error(
          { assetId: asset.id, key: asset.object_key, attempts: next.attempts, err: err.message },
          'bin-av-scan: storage stayed unreadable for this asset; marking it error',
        );
        result = {
          verdict: 'error',
          errorCode: 'AV_STORAGE_RETRIES_EXHAUSTED',
          message: `Storage could not be read for this file after ${STORAGE_DEFER_CAP} attempts over several hours: ${err.message}`,
        };
      } else {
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
    }
    const verdict = result.verdict;
    // Only the bytes that were scanned get the verdict (#484): if a new version replaced them
    // while the scan ran, the new upload stays pending for its own scan.
    const written = rows<{ id: string }>(
      await db.execute(sql`
        UPDATE bin_assets SET scan_status = ${verdict}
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
      continue;
    }
    if (verdict === 'infected') infected += 1;
    else if (verdict === 'error') {
      errored += 1;
      // A per-asset verdict (the queue's 'failed' listener only fires on a thrown job) is
      // always written, never throttled.
      await recordSystemError(db, {
        route: 'bin-av-scan',
        errorCode: result.errorCode ?? 'AV_SCAN_ERROR',
        message: result.message ?? 'AV scan failed',
        payload: { asset_id: asset.id, object_key: asset.object_key, mode: cfg.mode },
      });
    } else clean += 1;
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
    { jobId: job.id, candidates: pending.length, clean, infected, errored, deferred, superseded },
    'bin-av-scan: sweep complete',
  );
}
