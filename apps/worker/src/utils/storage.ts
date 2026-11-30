// Worker-side object storage over the platform bucket (S3_BUCKET), through the
// shared @bigbluebam/storage driver (issue #176). The S3 settings are parsed with
// the worker's own env rule (s3EnvSchema in env.ts): no default credentials, so
// without S3_ACCESS_KEY / S3_SECRET_KEY storage is "not configured". The driver
// is bound to the bucket and creates it on first write (the database-backup job
// may be the first writer on a fresh stack).
//
// The object reads (statObject, getObjectBuffer, readFirstByte, downloadObjectToFile) answer
// null / false ONLY when the object is positively gone (the driver's not-found).
// Storage trouble (an outage, a network or credential error) and storage not being
// configured at all are thrown, so a job retries or fails loudly and never takes an
// outage for a deleted file (#469). The sweep helpers (listObjectKeys,
// removeObject, presignedGetUrl) still degrade. Write helpers throw
// (StorageNotConfiguredError when not configured).

import { createReadStream, createWriteStream } from 'node:fs';
import { stat as fsStat, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import {
  __setEnvBootstrapDriverForTests,
  getEnvBootstrapDriver,
  isStorageConfigured,
  isStorageNotFoundError,
  requireEnvBootstrapDriver,
  StorageTimeoutError,
  withStorageTimeout,
  type StorageDriver,
} from '@bigbluebam/storage';
import { s3EnvSchema, type S3Env } from '../env.js';

let storageEnv: S3Env | null = null;

/** The worker's S3 settings, parsed once from process.env with the env.ts rule. */
export function workerStorageEnv(): S3Env {
  if (!storageEnv) storageEnv = s3EnvSchema.parse(process.env);
  return storageEnv;
}

/** The shared "is storage configured" rule over the worker's S3 settings. */
export const isWorkerStorageConfigured = (): boolean => isStorageConfigured(workerStorageEnv());

/** The worker's shared driver over S3_BUCKET, or null when storage is not configured. */
export const getWorkerStorageDriver = (): StorageDriver | null => getEnvBootstrapDriver(workerStorageEnv());
const driverOrNull = getWorkerStorageDriver;
const requireDriver = (): StorageDriver => requireEnvBootstrapDriver(workerStorageEnv());

/** Test hook: inject a driver (null = not configured), or undefined to re-read env. */
export function __setWorkerStorageDriverForTests(d: StorageDriver | null | undefined): void {
  __setEnvBootstrapDriverForTests(workerStorageEnv(), d);
}

export interface StoredObjectStat {
  size: number;
  contentType: string | null;
}

/**
 * How long statObject, getObjectBuffer, readFirstByte and downloadObjectToFile (#494) wait for
 * storage (#491): for a stat, for
 * the answer to a GET, and between two chunks of a GET's body (so a large object that keeps
 * arriving is never cut off). The minio client has no request timeout, so a black-holed endpoint
 * (network partition, dead NAT, a hung node) would otherwise hang the caller forever, and a sweep
 * that waits on it never reaches its outage handling. A timeout throws StorageTimeoutError, which
 * callers treat like any other storage trouble.
 */
export const WORKER_STORAGE_TIMEOUT_MS = 15_000;
let storageTimeoutMs = WORKER_STORAGE_TIMEOUT_MS;

/** Test hook: shorten the storage timeout, or undefined to restore the default. */
export function __setWorkerStorageTimeoutForTests(ms: number | undefined): void {
  storageTimeoutMs = ms ?? WORKER_STORAGE_TIMEOUT_MS;
}

export interface StorageReadOptions {
  /** Overrides WORKER_STORAGE_TIMEOUT_MS for this call. */
  timeoutMs?: number;
}

type ReleasableStream = NodeJS.ReadableStream & { destroy?: () => void };

/** Abort a GET by destroying its response stream, which closes the underlying request. */
function releaseStream(stream: NodeJS.ReadableStream): void {
  try {
    (stream as ReleasableStream).destroy?.();
  } catch {
    /* already closed */
  }
}

/**
 * Wait for a storage call at most `timeoutMs`. The minio client takes no AbortSignal, so a call
 * that times out cannot be cancelled before it answers; when it does answer late, `onLate`
 * releases what it returned (a GET's response stream), so an abandoned request does not hold its
 * socket and keep downloading into nothing (#491). Covers both orders of the late answer and the
 * timeout's rejection.
 */
async function bounded<T>(
  operation: string,
  work: Promise<T>,
  timeoutMs: number,
  onLate?: (value: T) => void,
): Promise<T> {
  let late = false;
  let answer: { value: T } | null = null;
  work.then(
    (value) => {
      answer = { value };
      if (late) onLate?.(value);
    },
    () => undefined,
  );
  try {
    return await withStorageTimeout(operation, work, timeoutMs);
  } catch (err) {
    if (err instanceof StorageTimeoutError) {
      late = true;
      const settled = answer as { value: T } | null;
      if (settled) onLate?.(settled.value);
    }
    throw err;
  }
}

/** Open a GET with the time budget; a response that arrives after it is released at once. */
function openStream<T extends { stream: NodeJS.ReadableStream }>(
  operation: string,
  open: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  return bounded(operation, open, timeoutMs, (late) => releaseStream(late.stream));
}

/**
 * Watch a GET's body for stalls: every chunk restarts an `idleMs` timer, and when a gap between
 * chunks (or the wait for the first one) runs past it, the stream is destroyed (aborting the
 * request) and `onStall` runs. Returns a function that stops watching. The one chunk-gap timer for
 * every body read here (getObjectBuffer, readFirstByte, downloadObjectToFile; #491, #494).
 */
function watchBodyStall(stream: NodeJS.ReadableStream, idleMs: number, onStall: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    stream.removeListener('data', arm);
  };
  function arm() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      stop();
      releaseStream(stream);
      onStall();
    }, idleMs);
  }
  stream.on('data', arm);
  arm();
  return stop;
}

/**
 * Collect a stream, waiting at most `idleMs` for each chunk. On a stall the stream is destroyed
 * (aborting the request) and StorageTimeoutError is thrown. With `firstOnly` it settles on the
 * first chunk (or the end) and releases the rest.
 */
function collect(
  stream: NodeJS.ReadableStream,
  operation: string,
  idleMs: number,
  firstOnly = false,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let done = false;
    let stopWatching: () => void = () => undefined;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      stopWatching();
      fn();
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (done) return;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (firstOnly) {
        finish(() => {
          releaseStream(stream);
          resolve(Buffer.concat(chunks));
        });
      }
    });
    stream.once('end', () => finish(() => resolve(Buffer.concat(chunks))));
    stream.once('error', (err) => finish(() => reject(err)));
    stopWatching = watchBodyStall(stream, idleMs, () =>
      finish(() => reject(new StorageTimeoutError(operation, idleMs))),
    );
  });
}

/**
 * Stat an object. Returns null only when the object does not exist. Throws when
 * storage is unreachable or failing (BullMQ retries), StorageTimeoutError when it
 * does not answer within WORKER_STORAGE_TIMEOUT_MS (#491), and
 * StorageNotConfiguredError when it is not configured (#469).
 */
export async function statObject(key: string, opts: StorageReadOptions = {}): Promise<StoredObjectStat | null> {
  const s = await bounded('stat', requireDriver().stat(key), opts.timeoutMs ?? storageTimeoutMs);
  if (!s) return null;
  return { size: s.size, contentType: s.contentType ?? null };
}

/**
 * Read an object fully into a Buffer. Used by the Bin AV-scan job and the extract
 * jobs. Returns null only when the object does not exist; storage trouble and
 * missing configuration are thrown, so a caller never reports an outage as a
 * deleted file (#469). The GET's answer and every gap between chunks are bounded by
 * WORKER_STORAGE_TIMEOUT_MS, and a timed-out GET is aborted (#491).
 */
export async function getObjectBuffer(key: string, opts: StorageReadOptions = {}): Promise<Buffer | null> {
  const driver = requireDriver();
  const timeoutMs = opts.timeoutMs ?? storageTimeoutMs;
  try {
    const { stream } = await openStream('get', driver.getStream(key), timeoutMs);
    return await collect(stream, 'get', timeoutMs);
  } catch (err) {
    if (isStorageNotFoundError(err)) return null;
    throw err;
  }
}

/** What streamObject found: the object's bytes were handed over, or it was over the size limit. */
export type StreamObjectResult =
  /** Every chunk was handed to `onChunk` (`stopped`: the callback asked to stop early). */
  | { outcome: 'read'; bytes: number; stopped: boolean }
  /** Larger than `maxBytes`: refused, by its reported size before any byte was read or while reading. */
  | { outcome: 'too_large'; size: number; maxBytes: number };

export interface StreamObjectOptions extends StorageReadOptions {
  /** Refuse an object larger than this, without reading it when the GET reports its size. */
  maxBytes?: number;
}

/**
 * Read an object chunk by chunk without holding it in memory (#505): getObjectBuffer collects the
 * whole object into one Buffer, so a multi-GB upload would exhaust the shared worker. Each chunk is
 * passed to `onChunk` in order; the stream is paused until the callback settles (so a slow
 * consumer, such as a clamd socket, applies backpressure instead of piling chunks up), and a
 * callback that returns `false` stops the read and releases the request. A throwing callback
 * rejects with its error. The read resolves only after the last `onChunk` call has settled, even
 * when the stream ends while it is still running (#510). Returns null only when the object does not exist; storage trouble and
 * missing configuration are thrown (#469). The GET's answer and every wait for a chunk (not
 * counting time spent inside `onChunk`) are bounded by WORKER_STORAGE_TIMEOUT_MS (#491).
 */
export async function streamObject(
  key: string,
  /** Return (or resolve to) `false` to stop reading; any other value continues. */
  onChunk: (chunk: Buffer) => unknown,
  opts: StreamObjectOptions = {},
): Promise<StreamObjectResult | null> {
  const driver = requireDriver();
  const timeoutMs = opts.timeoutMs ?? storageTimeoutMs;
  const maxBytes = opts.maxBytes;
  let opened: { stream: NodeJS.ReadableStream; size: number };
  try {
    opened = await openStream('get', driver.getStream(key), timeoutMs);
  } catch (err) {
    if (isStorageNotFoundError(err)) return null;
    throw err;
  }
  const { stream } = opened;
  if (maxBytes !== undefined && Number.isFinite(opened.size) && opened.size > maxBytes) {
    releaseStream(stream);
    return { outcome: 'too_large', size: opened.size, maxBytes };
  }
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let done = false;
    // #510: a chunk is with `onChunk` (the stream is paused until it settles). Node can emit 'end'
    // right after the last chunk when that chunk and EOF were buffered together, so 'end' alone
    // does not mean the consumer is finished; the read resolves only once the last chunk settled.
    let busy = false;
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clear();
      fn();
    };
    const arm = () => {
      clear();
      timer = setTimeout(
        () =>
          finish(() => {
            releaseStream(stream);
            reject(new StorageTimeoutError('get', timeoutMs));
          }),
        timeoutMs,
      );
    };
    stream.on('data', (raw: Buffer | string) => {
      if (done) return;
      clear();
      stream.pause();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      bytes += chunk.length;
      // The reported size can be missing or wrong; the limit holds on what actually arrives.
      if (maxBytes !== undefined && bytes > maxBytes) {
        finish(() => {
          releaseStream(stream);
          resolve({ outcome: 'too_large', size: bytes, maxBytes });
        });
        return;
      }
      busy = true;
      Promise.resolve()
        .then(() => onChunk(chunk))
        .then(
          (answer) => {
            busy = false;
            if (done) return;
            if (answer === false) {
              finish(() => {
                releaseStream(stream);
                resolve({ outcome: 'read', bytes, stopped: true });
              });
              return;
            }
            if (ended) {
              finish(() => resolve({ outcome: 'read', bytes, stopped: false }));
              return;
            }
            arm();
            stream.resume();
          },
          (err: unknown) => {
            busy = false;
            finish(() => {
              releaseStream(stream);
              reject(err);
            });
          },
        );
    });
    stream.once('end', () => {
      ended = true;
      // With a chunk still in `onChunk`, its settlement resolves the read (#510).
      if (!busy) finish(() => resolve({ outcome: 'read', bytes, stopped: false }));
    });
    stream.once('error', (err) => finish(() => reject(err)));
    arm();
  });
}

/**
 * Whether an object's bytes can be read: a ranged GET of the first byte, through the driver's
 * getRange when it has one (a plain GET stopped after the first chunk otherwise). A stat (HEAD) is
 * not enough to tell whether a read will work (#490): a MinIO erasure set that lost data shards,
 * or an S3 object in an archive tier, answers HEAD and fails GET. Returns true when a byte came
 * back (or the object is empty), false only when the object does not exist; storage trouble and
 * missing configuration are thrown (#469). Bounded like getObjectBuffer (#491).
 */
export async function readFirstByte(key: string, opts: StorageReadOptions = {}): Promise<boolean> {
  const driver = requireDriver();
  const timeoutMs = opts.timeoutMs ?? storageTimeoutMs;
  try {
    const open = driver.getRange ? driver.getRange(key, 0, 0) : driver.getStream(key);
    const { stream } = await openStream('get', open, timeoutMs);
    await collect(stream, 'get', timeoutMs, true);
    return true;
  } catch (err) {
    if (isStorageNotFoundError(err)) return false;
    // S3 refuses a range on an empty object with 416 InvalidRange: the object exists and was
    // served, and there is no byte to read.
    if ((err as { code?: string } | null)?.code === 'InvalidRange') return true;
    throw err;
  }
}

/**
 * Stream an object straight to a local file (ffmpeg and pg_restore need a file
 * on disk). Returns false only when the object does not exist; storage trouble
 * and missing configuration are thrown (#469). Bounded like getObjectBuffer
 * (#494): the GET's answer and every gap between body chunks wait at most
 * WORKER_STORAGE_TIMEOUT_MS, a stalled body is aborted by destroying its
 * response stream, and StorageTimeoutError is thrown. On any failure the
 * partial file is removed, so no caller can feed half an object to ffmpeg or
 * pg_restore.
 */
export async function downloadObjectToFile(
  key: string,
  destPath: string,
  opts: StorageReadOptions = {},
): Promise<boolean> {
  const driver = requireDriver();
  const timeoutMs = opts.timeoutMs ?? storageTimeoutMs;
  try {
    const { stream } = await openStream('get', driver.getStream(key), timeoutMs);
    let stalled = false;
    // Attached in the same tick as the pipeline, so no chunk flows before the file is piped.
    const stopWatching = watchBodyStall(stream, timeoutMs, () => {
      stalled = true;
    });
    try {
      await pipeline(stream, createWriteStream(destPath));
    } catch (err) {
      // The destroyed stream surfaces as a premature close; report it as the timeout it is.
      if (stalled) throw new StorageTimeoutError('get', timeoutMs);
      throw err;
    } finally {
      stopWatching();
    }
    return true;
  } catch (err) {
    await rm(destPath, { force: true }).catch(() => undefined);
    if (isStorageNotFoundError(err)) return false;
    throw err;
  }
}

/**
 * Upload a local file to an object key. Used for backup archives and transcoded
 * artifacts. Throws on failure so the caller can mark the work failed.
 */
export async function putObjectFromFile(key: string, srcPath: string, contentType: string): Promise<void> {
  const driver = requireDriver();
  const { size } = await fsStat(srcPath);
  await driver.put(key, createReadStream(srcPath), { contentType, size });
}

/**
 * Presigned GET URL for an object (24h default), or null when it cannot be
 * minted. Surfaced as a direct download link alongside the app-served path.
 */
export async function presignedGetUrl(key: string, expirySeconds = 24 * 60 * 60): Promise<string | null> {
  try {
    const driver = driverOrNull();
    if (!driver?.presignGet) return null;
    return await driver.presignGet(key, expirySeconds);
  } catch {
    return null;
  }
}

/**
 * Upload an in-memory Buffer to an object key (Blip captures, thumbnails, JSONL
 * exports). Throws on failure so the caller decides what to do.
 */
export async function putObjectBuffer(key: string, body: Buffer, contentType: string): Promise<void> {
  await requireDriver().put(key, body, { contentType, size: body.length });
}

/**
 * List every object key under a prefix (paged, bounded by `limit`). The object
 * store has no prefix delete, so capture GC (Blip §11.2) is list-then-delete.
 * Returns what it has on error so a GC sweep degrades to a partial or no-op run.
 */
export async function listObjectKeys(prefix: string, limit = 100_000): Promise<string[]> {
  const keys: string[] = [];
  try {
    const driver = driverOrNull();
    if (!driver) return keys;
    let cursor: string | undefined;
    do {
      const page = await driver.list(prefix, cursor);
      for (const o of page.objects) {
        keys.push(o.key);
        if (keys.length >= limit) return keys;
      }
      cursor = page.cursor;
    } while (cursor);
  } catch {
    // degrade
  }
  return keys;
}

/** Delete a single object. Best-effort: never throws mid-sweep. */
export async function removeObject(key: string): Promise<void> {
  try {
    await driverOrNull()?.delete(key);
  } catch {
    /* swallow */
  }
}
