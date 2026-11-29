/**
 * Blip timelapse compilation (Blip §23.4).
 *
 * Any filtered, ordered collection of capture-bearing entries can be stitched
 * into an MP4 — the intent case being a session timelapse (filter to one
 * session_id, order by seq, one frame per capture, fixed frame duration).
 *
 * The worker:
 *   1. Loads the blip_timelapse_jobs row + params, marks it running.
 *   2. Queries the ordered capture-bearing entries (capture_count > 0).
 *   3. Downloads the selected full images (object_key refs) to a temp dir. A
 *      frame that cannot be read is retried, then skipped and counted; only a
 *      run where no frame can be read fails (#481). Each read is time-bounded,
 *      and a run of failing frames stops the job (#486); a video that skipped
 *      frames is `ready` with a warning in `error` that counts them.
 *   4. Runs ffmpeg to assemble an MP4 at the chosen per-frame duration, padding
 *      mixed orientations to a common canvas (max_dimension ceiling).
 *   5. PUTs the MP4 to storage, sets the job to ready with the video ref +
 *      frame count, and emits timelapse.ready.
 *   6. On any failure, sets the job to failed with a plain message. Org users
 *      read the job's `error`, so the raw error (storage text, ffmpeg output)
 *      goes to the worker log and system_errors only.
 *
 * ffmpeg is already in the worker image (installed for bin-transcode); no
 * Dockerfile change. Storing the result as a *first-class Bin asset* (so it
 * picks up Bin's transcode proxy/poster columns) is a follow-up TODO — for now
 * the compiled video lives on the storage backbone and the ref is recorded on
 * the job row.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { publishBoltEvent, type BlipTimelapseJobData } from '@bigbluebam/shared';
import { StorageNotConfiguredError, withStorageTimeout } from '@bigbluebam/storage';
import { getDb } from '../utils/db.js';
import { getObjectBuffer, putObjectBuffer } from '../utils/storage.js';
import { recordSystemError } from '../utils/record-error.js';

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFMPEG_TIMEOUT_MS = Number(process.env.BLIP_TIMELAPSE_TIMEOUT_MS ?? 10 * 60_000);
const MAX_FRAMES = 5000;

interface JobRow {
  id: string;
  org_id: string;
  tracked_app_id: string;
  report_type: string | null;
  params: {
    filter?: Record<string, unknown>;
    order?: string;
    frame_duration_sec?: number;
    image_selection?: 'first' | 'all';
    max_dimension?: number;
  };
}

interface EntryRow {
  payload: { screen_captures?: Array<{ object_key?: string }> };
}

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

function run(cmd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), FFMPEG_TIMEOUT_MS);
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr });
    });
  });
}

async function exists(path: string): Promise<number> {
  try {
    const s = await stat(path);
    return s.size;
  } catch {
    return 0;
  }
}

/** Reads of one frame before it is skipped (#481). */
export const FRAME_READ_ATTEMPTS = 3;
/** Pause before each retry of a frame read. */
const FRAME_RETRY_DELAYS_MS = [250, 1_000];
/** Progress line every this many frames, so a long download is visibly alive. */
const FRAME_PROGRESS_EVERY = 100;
/** One frame read waits at most this long (#486). Without it a black-holed connection waited for
 *  the socket timeout on every read, for every frame, with the queue's one slot held. */
export const FRAME_READ_TIMEOUT_MS = 10_000;
/** Frames in a row that fail every read before the run stops (#486): storage is down, not one
 *  frame, so reading on would only hold the queue (concurrency 1) for hours. */
export const FRAME_FAILURE_BREAKER = 10;

export interface FrameDownloadResult {
  frameCount: number;
  /** Captures storage says do not exist (skipped, as always). */
  framesMissing: number;
  /** Captures that still could not be read after FRAME_READ_ATTEMPTS (skipped, #481). */
  framesFailed: number;
  lastError: string | null;
}

interface FrameDownloadOptions {
  read?: (key: string) => Promise<Buffer | null>;
  retryDelaysMs?: number[];
  readTimeoutMs?: number;
  breakerAfter?: number;
}

/** FRAME_FAILURE_BREAKER frames in a row could not be read; the run stops (#486). */
export class TimelapseStorageUnavailableError extends Error {
  constructor(
    readonly framesHandled: number,
    readonly total: number,
    readonly lastError: string | null,
  ) {
    super(`storage stopped answering after ${framesHandled} of ${total} frames: ${lastError ?? 'storage error'}`);
    this.name = 'TimelapseStorageUnavailableError';
  }
}

/**
 * Download the frames to numbered JPEGs in `dir`. Before #469 a storage error read as "missing"
 * and the frame was skipped; since then it throws, and one transient error on one frame of a long
 * run failed the whole timelapse for good (#481). Each frame read is now retried a bounded number
 * of times and then skipped and counted. Storage not being configured is not per-frame and is
 * thrown at once. Each read is bounded by FRAME_READ_TIMEOUT_MS, and FRAME_FAILURE_BREAKER frames
 * failing in a row throws TimelapseStorageUnavailableError instead of skipping through the rest
 * of the run (#486).
 */
export async function downloadTimelapseFrames(
  objectKeys: string[],
  dir: string,
  logger: Pick<Logger, 'info' | 'warn'>,
  opts: FrameDownloadOptions = {},
): Promise<FrameDownloadResult> {
  const delays = opts.retryDelaysMs ?? FRAME_RETRY_DELAYS_MS;
  const timeoutMs = opts.readTimeoutMs ?? FRAME_READ_TIMEOUT_MS;
  // The helper gets the same budget, so a frame read that times out is also aborted: its response
  // is destroyed when it arrives or stalls, instead of downloading on after the run moved on (#491).
  const read = opts.read ?? ((key: string) => getObjectBuffer(key, { timeoutMs }));
  const breakerAfter = opts.breakerAfter ?? FRAME_FAILURE_BREAKER;
  const out: FrameDownloadResult = { frameCount: 0, framesMissing: 0, framesFailed: 0, lastError: null };
  let failedInARow = 0;
  const started = Date.now();
  logger.info({ frames: objectKeys.length }, `blip-timelapse: downloading ${objectKeys.length} frames`);
  for (const [i, key] of objectKeys.entries()) {
    let buf: Buffer | null = null;
    let failed = false;
    for (let attempt = 1; ; attempt++) {
      try {
        buf = await withStorageTimeout('get', read(key), timeoutMs);
        failed = false;
        break;
      } catch (err) {
        if (err instanceof StorageNotConfiguredError) throw err;
        failed = true;
        out.lastError = err instanceof Error ? err.message : String(err);
        if (attempt >= FRAME_READ_ATTEMPTS) break;
        await new Promise((r) => setTimeout(r, delays[Math.min(attempt - 1, delays.length - 1)] ?? 0));
      }
    }
    if (failed) {
      out.framesFailed += 1;
      failedInARow += 1;
      logger.warn(
        { frame: i, attempts: FRAME_READ_ATTEMPTS, failedInARow, err: out.lastError },
        'blip-timelapse: a frame could not be read after retries; skipping it',
      );
      if (failedInARow >= breakerAfter) {
        logger.warn(
          { frame: i, total: objectKeys.length, failedInARow, elapsed_ms: Date.now() - started },
          'blip-timelapse: frames keep failing in a row; storage looks down, so the run stops here',
        );
        throw new TimelapseStorageUnavailableError(i + 1, objectKeys.length, out.lastError);
      }
    } else if (!buf) {
      // Storage answered "no such object", so the run of failures is broken.
      failedInARow = 0;
      out.framesMissing += 1;
    } else {
      failedInARow = 0;
      await writeFile(join(dir, `frame_${String(out.frameCount).padStart(5, '0')}.jpg`), buf);
      out.frameCount += 1;
    }
    if ((i + 1) % FRAME_PROGRESS_EVERY === 0) {
      logger.info(
        { done: i + 1, total: objectKeys.length, elapsed_ms: Date.now() - started },
        `blip-timelapse: ${i + 1}/${objectKeys.length} frames handled`,
      );
    }
  }
  return out;
}

/**
 * What the job row's `error` says about the frames, in words for the people who asked for the
 * timelapse. Org users read blip_timelapse_jobs.error, so it never carries storage error text,
 * bucket names or object keys; those go to the worker log and system_errors only.
 * Returns null when every frame landed.
 */
export function timelapseFramesMessage(frames: FrameDownloadResult, total: number): string | null {
  const skipped = frames.framesFailed + frames.framesMissing;
  if (frames.frameCount === 0) {
    return frames.framesFailed > 0
      ? 'No frames could be read from storage.'
      : 'None of the matching screen captures are in storage any more.';
  }
  if (skipped === 0) return null;
  return `Some frames could not be read from storage; ${skipped} of ${total} were skipped.`;
}

/** The job row's `error` when frames kept failing in a row and the run stopped (#486). */
export function timelapseStoppedMessage(framesHandled: number, total: number): string {
  return `Storage stopped answering while frames were read, so the timelapse was stopped after ${framesHandled} of ${total} frames. Try again later.`;
}

/** The job row's `error` for a failure that is not about the frames (ffmpeg, the upload). */
export const TIMELAPSE_BUILD_FAILED = 'The timelapse could not be built. The error was recorded for an administrator.';

export async function processBlipTimelapseJob(
  job: Job<BlipTimelapseJobData>,
  logger: Logger,
): Promise<void> {
  const db = getDb();
  const { job_id, org_id, tracked_app_id } = job.data;

  const jobRows = rows<JobRow>(
    await db.execute(sql`
      SELECT id, org_id, tracked_app_id, report_type, params
      FROM blip_timelapse_jobs
      WHERE id = ${job_id} AND org_id = ${org_id}
      LIMIT 1
    `),
  );
  const row = jobRows[0];
  if (!row) {
    logger.warn({ job_id }, 'blip-timelapse: job row not found');
    return;
  }

  await db.execute(sql`
    UPDATE blip_timelapse_jobs SET status = 'running' WHERE id = ${job_id}
  `);

  const dir = await mkdtemp(join(tmpdir(), 'blip-timelapse-'));
  try {
    const params = row.params ?? {};
    const frameDur = Number(params.frame_duration_sec) > 0 ? Number(params.frame_duration_sec) : 0.5;
    const imageSelection = params.image_selection === 'all' ? 'all' : 'first';
    const maxDim = Number(params.max_dimension) > 0 ? Math.floor(Number(params.max_dimension)) : 1280;
    const order = params.order === 'seq desc' ? sql`seq DESC` : sql`seq ASC`;

    // Minimal filter support: session_id equality is the intent case.
    const sessionId =
      params.filter && typeof params.filter.session_id === 'string'
        ? (params.filter.session_id as string)
        : null;
    const typeClause = row.report_type ? sql`AND report_type = ${row.report_type}` : sql``;
    const sessionClause = sessionId ? sql`AND session_id = ${sessionId}` : sql``;

    const entries = rows<EntryRow>(
      await db.execute(sql`
        SELECT payload
        FROM blip_entries
        WHERE org_id = ${org_id}
          AND tracked_app_id = ${tracked_app_id}
          AND capture_count > 0
          ${typeClause}
          ${sessionClause}
        ORDER BY ${order}
        LIMIT ${MAX_FRAMES}
      `),
    );

    // Collect the ordered object keys to fetch.
    const objectKeys: string[] = [];
    for (const e of entries) {
      const caps = e.payload?.screen_captures;
      if (!Array.isArray(caps) || caps.length === 0) continue;
      if (imageSelection === 'all') {
        for (const c of caps) if (c?.object_key) objectKeys.push(c.object_key);
      } else {
        const first = caps.find((c) => c?.object_key);
        if (first?.object_key) objectKeys.push(first.object_key);
      }
    }

    if (objectKeys.length === 0) {
      await db.execute(sql`
        UPDATE blip_timelapse_jobs
        SET status = 'failed', error = 'no capture-bearing entries matched', completed_at = NOW()
        WHERE id = ${job_id}
      `);
      logger.warn({ job_id }, 'blip-timelapse: no frames matched');
      return;
    }

    // Download frames to numbered JPEGs. A frame that cannot be read is retried, then skipped
    // and counted (#481); the job fails only when no frame at all could be read.
    const frames = await downloadTimelapseFrames(objectKeys, dir, logger.child({ job_id }));
    const frameCount = frames.frameCount;
    if (frameCount === 0) {
      // The row gets a plain message; the storage error text goes to the log and the System
      // Console only.
      await db.execute(sql`
        UPDATE blip_timelapse_jobs
        SET status = 'failed', error = ${timelapseFramesMessage(frames, objectKeys.length)}, completed_at = NOW()
        WHERE id = ${job_id}
      `);
      logger.warn({ job_id, ...frames }, 'blip-timelapse: all frame downloads failed');
      if (frames.framesFailed > 0) {
        await recordSystemError(db, {
          route: 'blip-timelapse',
          errorCode: 'TIMELAPSE_FRAMES_UNREADABLE',
          message: `No timelapse frame could be read from storage (${frames.framesFailed} of ${objectKeys.length} failed): ${frames.lastError ?? 'storage error'}`,
          payload: { job_id, org_id, tracked_app_id, frames: objectKeys.length, frames_failed: frames.framesFailed, frames_missing: frames.framesMissing },
        });
      }
      return;
    }

    // Assemble: -framerate (1/frameDur) input fps; pad to a common even canvas so
    // mixed orientations encode cleanly; yuv420p for broad playback.
    const outPath = join(dir, 'timelapse.mp4');
    const inputFps = 1 / frameDur;
    const vf =
      `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,` +
      `pad=${maxDim}:${maxDim}:(ow-iw)/2:(oh-ih)/2:color=black,` +
      `format=yuv420p`;
    const r = await run(FFMPEG, [
      '-y',
      '-framerate', String(inputFps),
      '-i', join(dir, 'frame_%05d.jpg'),
      '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-r', '30',
      '-movflags', '+faststart',
      outPath,
    ]);
    const size = await exists(outPath);
    if (r.code !== 0 || size === 0) {
      throw new Error(`ffmpeg failed (code ${r.code}): ${r.stderr.slice(-300)}`);
    }

    const mp4 = await readFile(outPath);
    const objectKey = `${org_id}/blip/timelapse/${job_id}.mp4`;
    await putObjectBuffer(objectKey, mp4, 'video/mp4');

    const videoAssetRef = {
      object_key: objectKey,
      content_type: 'video/mp4',
      bytes: size,
      sha256: createHash('sha256').update(mp4).digest('hex'),
    };

    // A video that skipped frames is ready but says so (#486): the row's error carries a plain
    // warning with the counts, so the gaps are visible instead of a silent `ready`.
    const skippedWarning = timelapseFramesMessage(frames, objectKeys.length);
    await db.execute(sql`
      UPDATE blip_timelapse_jobs
      SET status = 'ready',
          frame_count = ${frameCount},
          video_asset_ref = ${JSON.stringify(videoAssetRef)}::jsonb,
          error = ${skippedWarning},
          completed_at = NOW()
      WHERE id = ${job_id}
    `);

    await publishBoltEvent(
      'timelapse.ready',
      'blip',
      {
        job_id,
        tracked_app_id,
        video_asset_ref: videoAssetRef,
        frame_count: frameCount,
        frame_duration_sec: frameDur,
      },
      org_id,
    );

    logger.info(
      {
        job_id,
        frameCount,
        framesMissing: frames.framesMissing,
        framesFailed: frames.framesFailed,
        objectKey,
      },
      `blip-timelapse: ready (${frameCount} frames; ${frames.framesFailed} skipped as unreadable, ${frames.framesMissing} missing from storage)`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ job_id, err: message }, 'blip-timelapse: failed');
    const stopped = err instanceof TimelapseStorageUnavailableError ? err : null;
    await recordSystemError(db, {
      route: 'blip-timelapse',
      errorCode: stopped ? 'TIMELAPSE_STORAGE_UNAVAILABLE' : 'TIMELAPSE_FAILED',
      message,
      stack: stopped || !(err instanceof Error) ? null : (err.stack ?? null),
      payload: stopped
        ? { job_id, org_id, tracked_app_id, frames_handled: stopped.framesHandled, frames: stopped.total }
        : { job_id, org_id, tracked_app_id },
    });
    // Org users read this column: a plain message, never the raw error (ffmpeg output, storage
    // error text, object keys).
    const userMessage = stopped ? timelapseStoppedMessage(stopped.framesHandled, stopped.total) : TIMELAPSE_BUILD_FAILED;
    await db
      .execute(sql`
        UPDATE blip_timelapse_jobs
        SET status = 'failed', error = ${userMessage}, completed_at = NOW()
        WHERE id = ${job_id}
      `)
      .catch(() => undefined);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
