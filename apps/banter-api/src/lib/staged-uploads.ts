/**
 * Banter presigned uploads go through a staging key (#493), the pattern Bin uses for its own
 * presigned uploads (#488).
 *
 * POST /v1/files/presigned-upload used to presign a 1-hour PUT straight to the attachment's final
 * key. S3 accepts any number of PUTs to a presigned URL, so the uploader could replace a posted
 * attachment's bytes for up to an hour after others had seen it (and show a moderator something
 * other than what later readers get).
 *
 * Now the URL addresses a staging key (banter/staging/<uuid>-<name>) that nothing serves, and it
 * lives BANTER_PRESIGN_PUT_TTL_SECONDS (120 s, Bin's value). The response still names the FINAL key
 * (banter/uploads/<uuid>-<name>), which the client attaches to a message exactly as before. When the
 * message is posted, the poster's grant for that key is claimed (once, in the message transaction)
 * and only then are the staged bytes moved: a server-side copy to the final key, conditional on the
 * ETag just inspected, then the staging object is deleted. The final key is written once: a claim
 * that finds it already present (a direct upload, an earlier presigned upload, or a copy whose
 * transaction later rolled back) never writes it again. After the post, a reused URL can only write
 * the staging key, which nothing reads.
 */
import {
  DEFAULT_PRESIGN_PUT_TTL_SECONDS,
  StagedObjectChangedError,
  materializeStagedObject,
  withStorageTimeout,
  type StorageDriver,
} from '@bigbluebam/storage';

export { StagedObjectTooLargeError } from '@bigbluebam/storage';
import { BANTER_UPLOAD_PREFIX } from './attachment-download.js';

/** Where presigned PUTs land. Never served (isServableAttachmentKey accepts only BANTER_UPLOAD_PREFIX). */
export const BANTER_STAGING_PREFIX = 'banter/staging/';

/** A presigned PUT URL is requested right before the PUT; S3 checks expiry when the request starts. */
export const BANTER_PRESIGN_PUT_TTL_SECONDS = DEFAULT_PRESIGN_PUT_TTL_SECONDS;

/** The staging key for a final upload key, or null for a key that is not a Banter upload key. */
export function banterStagingKey(finalKey: string): string | null {
  if (!finalKey.startsWith(BANTER_UPLOAD_PREFIX)) return null;
  const rest = finalKey.slice(BANTER_UPLOAD_PREFIX.length);
  if (!rest || rest.includes('/')) return null;
  return `${BANTER_STAGING_PREFIX}${rest}`;
}

/** The staged bytes changed between the inspection and the copy; the post is refused and may be retried. */
export class StagedUploadChangedError extends Error {
  constructor(readonly key: string) {
    super('The upload changed while it was being attached');
    this.name = 'StagedUploadChangedError';
  }
}

/**
 * This post's promotion lease on a key was taken over by another post (#506): its own lease lapsed
 * while it was promoting. The post stops (it copies, deletes and commits nothing more for the key)
 * and answers 409; the other post now owns the key.
 */
export class UploadLeaseLostError extends Error {
  constructor(readonly key: string) {
    super('Another post took over this upload while it was being attached');
    this.name = 'UploadLeaseLostError';
  }
}

export interface MaterializeStagedUploadsOptions {
  maxBytes?: number;
  /**
   * Renew this post's promotion lease on `key` and report whether it still holds it (#506). Asked
   * before each key, right before its copy, and before every delete the promotion makes. A false
   * before the key or the copy stops the promotion with UploadLeaseLostError; a false before a
   * delete skips the delete, so a post that lost its lease never removes another post's final
   * object. Omit only when no lease is in play.
   */
  ownsKey?: (key: string) => Promise<boolean>;
}

/**
 * Move each leased key's staged bytes to its final key, once. Call it only with keys whose upload
 * grant this post holds the promotion lease on (leaseGrantsForPromotion), before the message
 * transaction claims them. A key with nothing staged (a direct upload, or a legacy key) is left alone.
 */
export async function materializeStagedUploads(
  driver: StorageDriver,
  keys: readonly string[],
  opts: MaterializeStagedUploadsOptions = {},
): Promise<Map<string, number>> {
  // #496: the real size of each key's object, for the attachment row. The client-declared
  // size_bytes is only a fallback for a key with nothing stored.
  const sizes = new Map<string, number>();
  const { ownsKey } = opts;
  for (const key of keys) {
    const stagingKey = banterStagingKey(key);
    if (!stagingKey) continue;
    // #506: renew the lease before each key (a long promotion keeps it), and stop at once when it
    // is gone rather than copying under a lease another post now holds.
    if (ownsKey && !(await ownsKey(key))) throw new UploadLeaseLostError(key);
    try {
      // The shared promotion (#498). Write-once: an object already at the final key is kept.
      // #496: a staged object over the org's maximum file size is refused (and deleted) before
      // anything is copied, so it never reaches a served key.
      const result = await materializeStagedObject(driver, {
        stagingKey,
        finalKey: key,
        keepExistingFinal: true,
        maxBytes: opts.maxBytes,
        ...(ownsKey
          ? {
              beforeCopy: async () => {
                if (!(await ownsKey(key))) throw new UploadLeaseLostError(key);
              },
              stillOwned: () => ownsKey(key),
            }
          : {}),
      });
      if (result.outcome !== 'not_staged') {
        sizes.set(key, result.final.size);
        continue;
      }
      // A direct upload (or a presigned one promoted by an earlier attempt): its size is the
      // object's, not what the client says.
      const direct = await withStorageTimeout('stat', driver.stat(key));
      if (direct) sizes.set(key, direct.size);
    } catch (err) {
      if (err instanceof StagedObjectChangedError) throw new StagedUploadChangedError(key);
      throw err;
    }
  }
  return sizes;
}
