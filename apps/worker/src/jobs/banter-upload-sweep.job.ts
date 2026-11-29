import { randomBytes } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { withStorageTimeout, type ObjectStat } from '@bigbluebam/storage';
import { getDb } from '../utils/db.js';
import { getWorkerStorageDriver, WORKER_STORAGE_TIMEOUT_MS } from '../utils/storage.js';
import { recordSystemError } from '../utils/record-error.js';

/**
 * Sweep abandoned Banter uploads (#501).
 *
 * A Banter upload is written before the message that attaches it is posted:
 *   - presigned uploads (#493) land at banter/staging/<name> and are promoted to
 *     banter/uploads/<name> when the message is posted;
 *   - direct uploads (POST /v1/files/upload) land at banter/uploads/<name> at once.
 * Each upload records a grant (banter_upload_grants) that lets its uploader attach the key for
 * UPLOAD_GRANT_TTL (7 days). A composer that is closed, a refused post, an expired grant, or a
 * failed best-effort staging delete leaves the object behind, and once the grant row is pruned
 * nothing names it. This sweep removes those objects, and only those:
 *
 *   staging  older than STAGING_GRACE_MS (1 hour, far past the 120 s PUT URL) and no live grant
 *            (unexpired, or holding a materialize lease) for its final key. A staging object is
 *            never served, and without a live grant no post can promote it.
 *   uploads  older than the grant TTL plus a day, no live grant, and no banter_message_attachments
 *            row naming it (storage_key or thumbnail_key). Without a live grant no post can claim
 *            it, and a key with no attachment row has no original channel, so the legacy re-share
 *            path cannot attach it either. A referenced object is never deleted.
 *
 * Neither banter_upload_grants nor banter_message_attachments has row-level security, and the
 * object keys carry no org, so this sweep reads them unbound (it never touches an RLS table).
 * Bounded per run (MAX_SCANNED objects listed per prefix, MAX_DELETED deletions in total), every
 * storage call is time-bounded, and progress is logged per page.
 */

// Mirrors apps/banter-api/src/lib/staged-uploads.ts (BANTER_STAGING_PREFIX),
// apps/banter-api/src/lib/attachment-download.ts (BANTER_UPLOAD_PREFIX) and
// apps/banter-api/src/lib/upload-grants.ts (UPLOAD_GRANT_TTL_MS). The worker cannot import an app;
// test/banter-upload-sweep.test.ts fails if these drift from the banter-api source.
export const BANTER_STAGING_PREFIX = 'banter/staging/';
export const BANTER_UPLOAD_PREFIX = 'banter/uploads/';
export const UPLOAD_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
export const STAGING_GRACE_MS = 60 * 60 * 1000;
export const UPLOAD_GRACE_MS = UPLOAD_GRANT_TTL_MS + DAY_MS;
export const MAX_SCANNED = 20_000;
export const MAX_DELETED = 2_000;
const LOOKUP_CHUNK = 500;

export interface BanterUploadSweepJobData {
  /** Test override for "now". */
  now?: string;
  /** Test override for where the wrap-around listing starts (a name suffix after the prefix). */
  start_after?: string;
}

export interface BanterUploadSweepResult {
  scanned: number;
  candidates: number;
  deleted: number;
  kept_referenced: number;
  failed: number;
  truncated: boolean;
}

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (Array.isArray(r) ? (r as Row[]) : (((r as { rows?: Row[] })?.rows ?? []) as Row[]));

/** Of `finalKeys`, the ones some live grant or (with `checkAttachments`) attachment row still names. */
async function referencedKeys(finalKeys: string[], checkAttachments: boolean): Promise<Set<string>> {
  const db = getDb();
  const out = new Set<string>();
  for (let i = 0; i < finalKeys.length; i += LOOKUP_CHUNK) {
    const chunk = finalKeys.slice(i, i + LOOKUP_CHUNK);
    const list = sql.join(
      chunk.map((k) => sql`${k}`),
      sql`, `,
    );
    const grants = await db.execute(sql`
      SELECT storage_key AS key FROM banter_upload_grants
      WHERE storage_key IN (${list})
        AND (expires_at > now() OR materialize_lease_until > now())
    `);
    for (const r of rowsOf(grants)) out.add(String(r.key));
    if (!checkAttachments) continue;
    const attached = await db.execute(sql`
      SELECT storage_key AS key FROM banter_message_attachments WHERE storage_key IN (${list})
      UNION
      SELECT thumbnail_key AS key FROM banter_message_attachments WHERE thumbnail_key IN (${list})
    `);
    for (const r of rowsOf(attached)) out.add(String(r.key));
  }
  return out;
}

export async function processBanterUploadSweepJob(
  job: Job<BanterUploadSweepJobData>,
  logger: Logger,
): Promise<BanterUploadSweepResult> {
  const result: BanterUploadSweepResult = {
    scanned: 0,
    candidates: 0,
    deleted: 0,
    kept_referenced: 0,
    failed: 0,
    truncated: false,
  };
  const driver = getWorkerStorageDriver();
  if (!driver) {
    logger.info({ jobId: job.id }, 'banter-upload-sweep: storage is not configured; nothing to sweep');
    return result;
  }
  const now = job.data?.now ? new Date(job.data.now).getTime() : Date.now();
  const started = Date.now();
  logger.info({ jobId: job.id }, 'banter-upload-sweep: starting (staging, then uploads)');

  const passes = [
    { prefix: BANTER_STAGING_PREFIX, graceMs: STAGING_GRACE_MS, checkAttachments: false },
    { prefix: BANTER_UPLOAD_PREFIX, graceMs: UPLOAD_GRACE_MS, checkAttachments: true },
  ];

  try {
    for (const pass of passes) {
      // The listing starts at a random point and wraps around (`after`, then `upTo`), so a bucket
      // with more than MAX_SCANNED live uploads is still swept a different slice each run instead
      // of rescanning the same first MAX_SCANNED keys forever.
      const start = pass.prefix + (job.data?.start_after ?? randomBytes(4).toString('hex'));
      const segments: Array<{ cursor: string | undefined; keep: (key: string) => boolean }> = [
        { cursor: start, keep: (key) => key > start },
        { cursor: undefined, keep: (key) => key <= start },
      ];
      let scannedHere = 0;
      let page = 0;
      for (const segment of segments) {
        let cursor = segment.cursor;
        let segmentDone = false;
        while (!segmentDone) {
          if (scannedHere >= MAX_SCANNED || result.deleted >= MAX_DELETED) {
            result.truncated = true;
            break;
          }
          const listed: { objects: ObjectStat[]; cursor?: string } = await withStorageTimeout(
            'list',
            driver.list(pass.prefix, cursor),
            WORKER_STORAGE_TIMEOUT_MS,
          );
          cursor = listed.cursor;
          segmentDone = !cursor;
          page += 1;
          const inSegment = listed.objects.filter((o) => segment.keep(o.key));
          // The wrap-around segment ends where the first one began.
          if (segment.cursor === undefined && inSegment.length < listed.objects.length) segmentDone = true;
          scannedHere += inSegment.length;
          result.scanned += inSegment.length;

          // Only names directly under the prefix are Banter uploads; the age test comes first so a
          // fresh upload is never even looked up.
          const old = inSegment.filter((o) => {
            const name = o.key.slice(pass.prefix.length);
            return (
              o.key.startsWith(pass.prefix) && !!name && !name.includes('/') && now - o.modifiedAt.getTime() > pass.graceMs
            );
          });
          const finalKeyOf = (key: string) => BANTER_UPLOAD_PREFIX + key.slice(pass.prefix.length);
          const referenced =
            old.length > 0
              ? await referencedKeys(
                  old.map((o) => finalKeyOf(o.key)),
                  pass.checkAttachments,
                )
              : new Set<string>();
          result.candidates += old.length;

          for (const o of old) {
            if (referenced.has(finalKeyOf(o.key))) {
              result.kept_referenced += 1;
              continue;
            }
            if (result.deleted >= MAX_DELETED) {
              result.truncated = true;
              break;
            }
            try {
              await withStorageTimeout('delete', driver.delete(o.key), WORKER_STORAGE_TIMEOUT_MS);
              result.deleted += 1;
            } catch (err) {
              result.failed += 1;
              logger.warn({ err, key: o.key }, 'banter-upload-sweep: delete failed; the next run retries it');
            }
          }
          logger.info(
            {
              prefix: pass.prefix,
              page,
              listed: inSegment.length,
              old: old.length,
              deleted_total: result.deleted,
              elapsed_ms: Date.now() - started,
            },
            'banter-upload-sweep: page done',
          );
        }
      }
    }
  } catch (err) {
    // Storage or the database is unavailable: stop, say so on the System Console, and let the next
    // scheduled run pick up where this one left off (nothing here is partial: each object is
    // either deleted or left for the next run).
    await recordSystemError(getDb(), {
      route: 'banter-upload-sweep',
      errorCode: 'BANTER_UPLOAD_SWEEP_FAILED',
      message: `Banter upload sweep stopped early: ${(err as Error).message}`,
      payload: { ...result },
      throttleMs: 6 * 60 * 60 * 1000,
    });
    logger.error({ err, ...result }, 'banter-upload-sweep: stopped early');
    throw err;
  }

  logger.info({ ...result, elapsed_ms: Date.now() - started }, 'banter-upload-sweep: done');
  if (result.truncated) {
    logger.warn({ ...result }, 'banter-upload-sweep: hit its per-run bound; the next run continues');
  }
  return result;
}
