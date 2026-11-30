// Staged presigned uploads: the one implementation of "move the bytes a client PUT to a staging
// key onto the final key nothing but the server writes" (#498). Bin (#488) and Banter (#493) both
// presign a PUT to a never-served staging key and, when the upload is confirmed, promote the
// staged bytes. Each used to hand-write the stat / copy / verify / clean-up sequence, and the two
// copies drifted apart in safety-relevant ways (one verified the copy and removed a partial one,
// the other did neither; neither checked the size against a limit). Every app that presigns
// uploads calls materializeStagedObject instead; the DB claim that decides WHO may promote a key
// stays in each app (pass it as `beforeCopy`, or take it before calling).

import type { ObjectStat, StorageDriver } from './driver.js';
import { DEFAULT_STORAGE_TIMEOUT_MS, isStoragePreconditionFailedError, withStorageTimeout } from './errors.js';

/**
 * Lifetime of a presigned PUT URL to a staging key. The URL is requested right before the PUT, and
 * S3 checks expiry when a request starts (a long upload that started in time completes), so two
 * minutes is ample, and it bounds how long a leaked URL can litter the staging key.
 */
export const DEFAULT_PRESIGN_PUT_TTL_SECONDS = 120;

/**
 * Budget for the server-side copy. A copy of a large object takes longer than a stat, so it gets
 * its own, larger bound; it is still bounded, because the minio client has no request timeout and
 * a black-holed endpoint would otherwise hang the caller forever (#499).
 */
export const DEFAULT_STAGED_COPY_TIMEOUT_MS = 5 * 60_000;

/** The staged object is larger than the caller allows. Maps to 413 FILE_TOO_LARGE. */
export class StagedObjectTooLargeError extends Error {
  readonly statusCode = 413;
  readonly code = 'FILE_TOO_LARGE';
  constructor(
    readonly finalKey: string,
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`The uploaded file is ${size} bytes, over the maximum of ${maxBytes} bytes`);
    this.name = 'StagedObjectTooLargeError';
  }
}

/** The staged bytes changed between the inspection and the copy (the ifMatch failed). Maps to 409. */
export class StagedObjectChangedError extends Error {
  readonly statusCode = 409;
  readonly code = 'UPLOAD_CHANGED';
  constructor(readonly finalKey: string) {
    super('The upload changed while it was being attached');
    this.name = 'StagedObjectChangedError';
  }
}

/** The copy reported success but the final key does not hold the inspected object. Maps to 502. */
export class StagedObjectNotLandedError extends Error {
  readonly statusCode = 502;
  readonly code = 'STORAGE_ERROR';
  constructor(readonly finalKey: string) {
    super('The uploaded object did not arrive at its final location');
    this.name = 'StagedObjectNotLandedError';
  }
}

/** The storage provider has no server-side copy, so a staged upload cannot be promoted. Maps to 503. */
export class StagedCopyUnsupportedError extends Error {
  readonly statusCode = 503;
  readonly code = 'STORAGE_COPY_UNSUPPORTED';
  constructor() {
    super('The storage provider cannot copy objects, so a presigned upload cannot be completed');
    this.name = 'StagedCopyUnsupportedError';
  }
}

export interface MaterializeStagedObjectOptions {
  stagingKey: string;
  finalKey: string;
  /** Refuse (and delete) a staged object larger than this. Omit for no limit. */
  maxBytes?: number;
  /**
   * Write-once final key: when an object is already at `finalKey`, keep it, skip the copy and
   * report `final_exists`. Without it the copy always runs (the caller's claim guarantees the
   * final key is not yet referenced).
   */
  keepExistingFinal?: boolean;
  /**
   * Runs after the staged object has been inspected and accepted, right before the copy. Bin takes
   * its compare-and-set claim here. A throw aborts with nothing copied.
   */
  beforeCopy?: (staged: ObjectStat) => Promise<void>;
  /**
   * Whether the caller still holds the right to write these keys (#506). Asked right before every
   * delete (the staging object, and a partial or wrong copy at the final key). When it resolves
   * false (or throws), nothing is deleted: another holder may own the final key by now, and its
   * committed message may already point at it. A caller whose claim is a lease that can lapse
   * (Banter) must pass it; a caller whose claim cannot be taken over (Bin's compare-and-set on the
   * version row) omits it, and every delete runs as before.
   */
  stillOwned?: () => Promise<boolean>;
  /** Budget for each stat and delete. Default DEFAULT_STORAGE_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Budget for the copy. Default DEFAULT_STAGED_COPY_TIMEOUT_MS. */
  copyTimeoutMs?: number;
}

export type MaterializeStagedObjectResult =
  /** Nothing at the staging key (a direct upload, or an upload that was never PUT). */
  | { outcome: 'not_staged' }
  /** keepExistingFinal and the final key already held an object; `final` is its stat. */
  | { outcome: 'final_exists'; final: ObjectStat }
  /** The staged bytes were copied; `final` is the stat of what landed (its real size). */
  | { outcome: 'copied'; final: ObjectStat };

/** A multipart ETag ("<md5>-<parts>") is not the MD5 of the bytes and changes on copy. */
const comparableIntegrity = (tag: string) => !!tag && !tag.includes('-');

/**
 * Promote a staged upload:
 *   1. stat the staging key (nothing there: `not_staged`);
 *   2. refuse an object over `maxBytes`, deleting it, before anything is copied;
 *   3. with `keepExistingFinal`, keep an object already at the final key;
 *   4. run `beforeCopy` (the caller's claim);
 *   5. copy staging -> final, conditional on the ETag inspected in step 1;
 *   6. stat the final key and check it holds the inspected object (size, and ETag when comparable);
 *   7. on any failure in 5-6, remove whatever landed at the final key, then rethrow
 *      (StagedObjectChangedError for a failed ifMatch);
 *   8. delete the staging object (best effort) and return the final stat.
 * Every delete (2, 3, 7, 8) first asks `stillOwned`, when given, and is skipped once it says no.
 *
 * Every storage call is bounded (StorageTimeoutError on expiry). A timed-out copy may still finish
 * in the background, so never hold a DB transaction or row lock across this call (#499).
 */
export async function materializeStagedObject(
  driver: StorageDriver,
  opts: MaterializeStagedObjectOptions,
): Promise<MaterializeStagedObjectResult> {
  const { stagingKey, finalKey } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;
  const copyTimeoutMs = opts.copyTimeoutMs ?? DEFAULT_STAGED_COPY_TIMEOUT_MS;
  const owned = async () => {
    if (!opts.stillOwned) return true;
    return opts.stillOwned().catch(() => false);
  };
  // Every delete is conditional on still owning the keys (#506): a caller that lost its claim
  // leaves both keys to their new owner.
  const bestEffortDelete = async (key: string) => {
    if (!(await owned())) return;
    await withStorageTimeout('delete', driver.delete(key), timeoutMs).catch(() => undefined);
  };

  const staged = await withStorageTimeout('stat', driver.stat(stagingKey), timeoutMs);
  if (!staged) return { outcome: 'not_staged' };

  if (opts.maxBytes !== undefined && staged.size > opts.maxBytes) {
    await bestEffortDelete(stagingKey);
    throw new StagedObjectTooLargeError(finalKey, staged.size, opts.maxBytes);
  }

  if (opts.keepExistingFinal) {
    const existing = await withStorageTimeout('stat', driver.stat(finalKey), timeoutMs);
    if (existing) {
      await bestEffortDelete(stagingKey);
      return { outcome: 'final_exists', final: existing };
    }
  }

  if (!driver.copyTo) throw new StagedCopyUnsupportedError();
  const copyTo = driver.copyTo.bind(driver);
  if (opts.beforeCopy) await opts.beforeCopy(staged);

  let final: ObjectStat | null;
  try {
    await withStorageTimeout(
      'copy',
      copyTo(finalKey, stagingKey, staged.integrity ? { ifMatch: staged.integrity } : undefined),
      copyTimeoutMs,
    );
    final = await withStorageTimeout('stat', driver.stat(finalKey), timeoutMs);
    const integrityDiffers =
      !!final &&
      comparableIntegrity(staged.integrity) &&
      comparableIntegrity(final.integrity) &&
      final.integrity !== staged.integrity;
    if (!final || final.size !== staged.size || integrityDiffers) throw new StagedObjectNotLandedError(finalKey);
  } catch (err) {
    // Nothing references the final key yet (the caller's claim guarantees it), so a partial or
    // wrong copy is removed rather than left for a retry to mistake for the real bytes. Only while
    // the claim is still held (`stillOwned`): once it is lost, another holder may have copied or
    // committed the final key, and deleting it would delete their attachment.
    await bestEffortDelete(finalKey);
    if (isStoragePreconditionFailedError(err)) throw new StagedObjectChangedError(finalKey);
    throw err;
  }

  // Best effort: a leftover staging object is never served, and each app sweeps its staging prefix.
  await bestEffortDelete(stagingKey);
  return { outcome: 'copied', final };
}
