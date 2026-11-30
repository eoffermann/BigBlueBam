import { randomUUID } from 'node:crypto';
import { and, eq, desc, isNull, sql } from 'drizzle-orm';
import { BIN_SERVE_READ_POLICY, binVerdictReadable } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { binAssets, binAssetVersions } from '../db/schema/index.js';
import {
  StagedCopyUnsupportedError,
  StagedObjectChangedError,
  StagedObjectNotLandedError,
  StagedObjectTooLargeError,
  materializeStagedObject,
  type ObjectStat,
} from '@bigbluebam/storage';
import { getMediaDriver, buildBinObjectKey, buildBinStagingKey } from '../lib/storage.js';
import { env } from '../env.js';
import { NotFoundError } from './folder.service.js';

export { NotFoundError } from './folder.service.js';

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

/** A presigned upload over BIN_PRESIGNED_MAX_FILE_SIZE_BYTES (#505). Maps to 413 FILE_TOO_LARGE. */
export class FileTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`The file is ${size} bytes, over the maximum of ${maxBytes} bytes for a direct upload`);
    this.name = 'FileTooLargeError';
  }
}

export interface CreateAssetInput {
  name: string;
  content_type: string;
  folder_id?: string | null;
  project_id?: string | null;
  visibility?: 'organization' | 'project' | 'private';
  tags?: string[];
}

export interface UpdateAssetInput {
  name?: string;
  folder_id?: string | null;
  tags?: string[];
}

const VISIBILITIES = new Set(['organization', 'project', 'private']);

export async function listAssets(
  orgId: string,
  opts: {
    folder_id?: string | null;
    project_id?: string;
    include_archived?: boolean;
    tag?: string;
  } = {},
) {
  const conditions = [eq(binAssets.org_id, orgId)];
  if (opts.folder_id === null) {
    conditions.push(isNull(binAssets.folder_id));
  } else if (typeof opts.folder_id === 'string') {
    conditions.push(eq(binAssets.folder_id, opts.folder_id));
  }
  if (opts.project_id) {
    conditions.push(eq(binAssets.project_id, opts.project_id));
  }
  if (opts.tag) {
    conditions.push(sql`${binAssets.tags} @> ARRAY[${opts.tag}]::text[]`);
  }
  if (!opts.include_archived) {
    conditions.push(isNull(binAssets.archived_at));
  }
  return db
    .select()
    .from(binAssets)
    .where(and(...conditions))
    .orderBy(desc(binAssets.created_at));
}

export async function getAsset(id: string, orgId: string) {
  const rows = await db
    .select()
    .from(binAssets)
    .where(and(eq(binAssets.id, id), eq(binAssets.org_id, orgId)))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError('Asset not found');
  return rows[0]!;
}

export async function createAsset(input: CreateAssetInput, orgId: string, userId: string) {
  const visibility = input.visibility && VISIBILITIES.has(input.visibility) ? input.visibility : 'organization';
  // An asset is created with no version yet; the first POST /assets/:id/versions
  // + complete mints version 1 and advances current_version_id. object_key on
  // the asset row mirrors the active version's key (empty until first complete).
  const rows = await db
    .insert(binAssets)
    .values({
      org_id: orgId,
      project_id: input.project_id ?? null,
      folder_id: input.folder_id ?? null,
      name: input.name,
      content_type: input.content_type,
      object_key: '',
      size: 0,
      scan_status: 'pending',
      visibility,
      tags: input.tags ?? [],
      created_by: userId,
    })
    .returning();
  return rows[0]!;
}

/**
 * Patch an asset's mutable metadata (name, folder, tags). Org-scoped; only the
 * fields present in `input` are written. folder_id may be set to null to move
 * the asset back to root. Throws NotFoundError if the asset does not exist in
 * this org.
 */
export async function updateAsset(id: string, orgId: string, input: UpdateAssetInput) {
  const updates: Partial<typeof binAssets.$inferInsert> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.folder_id !== undefined) updates.folder_id = input.folder_id;
  if (input.tags !== undefined) updates.tags = input.tags;
  if (Object.keys(updates).length === 0) {
    // Nothing to change — return the current row (still org-scoped).
    return getAsset(id, orgId);
  }
  const rows = await db
    .update(binAssets)
    .set(updates)
    .where(and(eq(binAssets.id, id), eq(binAssets.org_id, orgId)))
    .returning();
  if (rows.length === 0) throw new NotFoundError('Asset not found');
  return rows[0]!;
}

/**
 * Distinct tags applied across all non-archived assets in the org, sorted
 * alphabetically. Powers tag-filter pickers.
 */
export async function listTags(orgId: string): Promise<string[]> {
  const result = await db.execute<{ t: string }>(
    sql`SELECT DISTINCT unnest(tags) AS t FROM bin_assets WHERE org_id = ${orgId} AND archived_at IS NULL ORDER BY t`,
  );
  // db.execute returns an array-like RowList directly (postgres-js); fall back to
  // a { rows } envelope defensively to match the rest of the codebase.
  const rows = Array.isArray(result)
    ? (result as unknown as { t: string }[])
    : ((result as { rows?: { t: string }[] })?.rows ?? []);
  return rows.map((r) => r.t);
}

export async function archiveAsset(id: string, orgId: string) {
  const rows = await db
    .update(binAssets)
    .set({ archived_at: new Date() })
    .where(and(eq(binAssets.id, id), eq(binAssets.org_id, orgId), isNull(binAssets.archived_at)))
    .returning();
  if (rows.length === 0) {
    // Either not found or already archived — disambiguate.
    await getAsset(id, orgId);
    throw new ConflictError('Asset is already archived');
  }
  return rows[0]!;
}

export interface DeleteAssetResult {
  id: string;
  deleted: boolean;
  storage_removed: number;
  storage_missing: number;
  error?: string;
}

/**
 * Hard-delete an asset: remove its bytes (best-effort, decoupled) and its
 * catalog row. Child rows (versions, data sessions/schemas/comments) all
 * cascade on the bin_assets delete (migrations 0205/0207), so one DELETE
 * suffices.
 *
 * Byte removal is best-effort per key: a missing/already-gone object is a
 * NORMAL outcome (counted as storage_missing), never an error. This is what
 * lets us clear assets whose upload never completed (object_key='') and the
 * two production rows stuck at scan_status='pending' forever. The row is
 * deleted regardless of whether any bytes were found.
 *
 * Note: bay_assets.bin_asset_id is a soft link (no FK, migration 0214), so a
 * Bin asset under Bay review can be deleted and leaves a dangling link. That
 * is accepted and intentional.
 */
export async function deleteAsset(id: string, orgId: string): Promise<DeleteAssetResult> {
  const asset = await getAsset(id, orgId); // 404 if not in this org

  // Gather every object key this asset owns: each version's bytes plus the
  // asset's active/derived keys. De-dupe and drop empties.
  const versionRows = await db
    .select({ id: binAssetVersions.id, object_key: binAssetVersions.object_key })
    .from(binAssetVersions)
    .where(eq(binAssetVersions.asset_id, id));
  const keys = new Set<string>();
  for (const v of versionRows) if (v.object_key) keys.add(v.object_key);
  for (const k of [asset.object_key, asset.proxy_object_key, asset.poster_object_key]) {
    if (k) keys.add(k);
  }

  const driver = getMediaDriver();
  let removed = 0;
  let missing = 0;
  // Presigned-upload staging objects (#488): an upload that was never completed, or a PUT URL
  // reused after completion, leaves one. They are only counted when actually present, since most
  // versions never had one.
  for (const v of versionRows) {
    const stagingKey = buildBinStagingKey(orgId, id, v.id);
    try {
      if (await driver.stat(stagingKey)) {
        await driver.delete(stagingKey);
        removed += 1;
      }
    } catch {
      // Best effort, exactly like the version bytes below.
    }
  }
  for (const key of keys) {
    try {
      // stat first so a genuinely-gone object is counted as missing rather
      // than removed; delete() itself is idempotent on most drivers.
      const stat = await driver.stat(key).catch(() => null);
      await driver.delete(key);
      if (stat) removed += 1;
      else missing += 1;
    } catch {
      // A failed delete (transient provider error, or object already gone)
      // must not block removing the catalog row — count it as missing.
      missing += 1;
    }
  }

  await db.delete(binAssets).where(and(eq(binAssets.id, id), eq(binAssets.org_id, orgId)));
  return { id, deleted: true, storage_removed: removed, storage_missing: missing };
}

/**
 * Hard-delete many assets. Never throws for a missing/already-deleted id —
 * that id is reported with deleted:false and an error string so the caller
 * (and UI) can surface partial outcomes.
 */
export async function deleteAssets(ids: string[], orgId: string): Promise<DeleteAssetResult[]> {
  const results: DeleteAssetResult[] = [];
  for (const id of ids) {
    try {
      results.push(await deleteAsset(id, orgId));
    } catch (err) {
      results.push({
        id,
        deleted: false,
        storage_removed: 0,
        storage_missing: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

export async function listVersions(assetId: string, orgId: string) {
  await getAsset(assetId, orgId);
  return db
    .select()
    .from(binAssetVersions)
    .where(eq(binAssetVersions.asset_id, assetId))
    .orderBy(desc(binAssetVersions.version_number));
}

export async function getVersion(versionId: string, orgId: string) {
  const rows = await db
    .select({ version: binAssetVersions, asset_org: binAssets.org_id })
    .from(binAssetVersions)
    .innerJoin(binAssets, eq(binAssets.id, binAssetVersions.asset_id))
    .where(eq(binAssetVersions.id, versionId))
    .limit(1);
  const row = rows[0];
  if (!row || row.asset_org !== orgId) throw new NotFoundError('Version not found');
  return row.version;
}

// ---------------------------------------------------------------------------
// Upload flow (Bin master §9.2)
// ---------------------------------------------------------------------------

export interface PresignedVersionUpload {
  version_id: string;
  object_key: string;
  upload_url: string;
  expires_in: number;
  method: 'PUT';
}

/**
 * Step 1 of upload: reserve a version row in a `pending` storage state and hand
 * back a presigned PUT so the browser uploads bytes directly to the provider
 * (bytes skip the API). The row is finalized by completeVersion() after the PUT.
 * In this slice we use the bootstrap `local` driver (binding_id stays null).
 *
 * The PUT targets the version's staging key, never its final key (#488). The
 * version row records the final key, which holds no object until completeVersion
 * copies the staged bytes there, and which no client is ever given a URL for.
 * `object_key` in the response is that final key; `upload_url` addresses staging.
 */
export async function presignVersionUpload(
  assetId: string,
  orgId: string,
  userId: string,
  opts: { filename?: string; content_type?: string; size?: number } = {},
): Promise<PresignedVersionUpload> {
  // A declared size over the limit is refused before a version is reserved (#505). The declaration
  // is only a courtesy check: completeVersion enforces the limit on the bytes that actually landed.
  const maxBytes = env.BIN_PRESIGNED_MAX_FILE_SIZE_BYTES;
  if (opts.size !== undefined && opts.size > maxBytes) throw new FileTooLargeError(opts.size, maxBytes);
  const asset = await getAsset(assetId, orgId);
  const driver = getMediaDriver();
  // completeVersion moves the staged bytes with a server-side copy, so a provider without one
  // cannot finish a presigned upload: refuse before handing out a URL.
  if (!driver.presignPut || !driver.copyTo) {
    throw new StorageError('Active media provider does not support presigned uploads');
  }
  const contentType = opts.content_type ?? asset.content_type ?? 'application/octet-stream';
  const filename = opts.filename ?? asset.name;
  const versionUuid = randomUUID();
  const objectKey = buildBinObjectKey(orgId, assetId, versionUuid, filename);

  const nextNumber = await nextVersionNumber(assetId);
  const inserted = await db
    .insert(binAssetVersions)
    .values({
      id: versionUuid,
      asset_id: assetId,
      version_number: nextNumber,
      binding_id: null,
      object_key: objectKey,
      size: 0,
      content_type: contentType,
      uploaded_by: userId,
    })
    .returning();

  const url = await driver.presignPut(buildBinStagingKey(orgId, assetId, versionUuid), env.PRESIGN_PUT_TTL_SECONDS, {
    contentType,
  });
  return {
    version_id: inserted[0]!.id,
    object_key: objectKey,
    upload_url: url,
    expires_in: env.PRESIGN_PUT_TTL_SECONDS,
    method: 'PUT',
  };
}

async function nextVersionNumber(assetId: string): Promise<number> {
  const rows = await db
    .select({ n: binAssetVersions.version_number })
    .from(binAssetVersions)
    .where(eq(binAssetVersions.asset_id, assetId))
    .orderBy(desc(binAssetVersions.version_number))
    .limit(1);
  return (rows[0]?.n ?? 0) + 1;
}

/**
 * Step 2 of upload: the client confirms the PUT landed. The bytes are at the
 * version's staging key, which the client's presigned URL can still overwrite
 * until it expires (#488), so they are moved to the version's final key, which
 * no client can write, before anything trusts them:
 *
 *   1. HEAD the staging object (size + ETag). One over BIN_PRESIGNED_MAX_FILE_SIZE_BYTES is
 *      deleted and refused (FileTooLargeError, 413) before anything is claimed or copied (#505).
 *   2. Claim the version: a compare-and-set on `integrity IS NULL`, so a version
 *      completes exactly once and the final key is written exactly once. A second
 *      complete (a replay after the PUT URL was reused) is a 409.
 *   3. Server-side copy staging -> final, conditional on the ETag from step 1, so
 *      the copy carries exactly the bytes that were inspected.
 *   4. HEAD the final object and record ITS size/integrity (what the AV scan reads
 *      and what is served), then delete the staging object.
 *   5. Advance the asset to the final key with scan_status='pending'.
 *
 * After this, a reused PUT URL can only write the staging key, which nothing
 * reads: the scan verdict and every download are bound to the final key's bytes.
 */
export async function completeVersion(versionId: string, orgId: string) {
  const version = await getVersion(versionId, orgId);
  if (version.integrity !== null) {
    throw new ConflictError('This version has already been completed');
  }
  const driver = getMediaDriver();
  if (!driver.copyTo) {
    throw new StorageError('Active media provider does not support presigned uploads');
  }
  const stagingKey = buildBinStagingKey(orgId, version.asset_id, versionId);

  // 1-4 are the shared staged-upload promotion (#498): stat the staging object, take the claim
  // (step 2, as beforeCopy), copy pinned to the inspected ETag, verify what landed at the final key,
  // remove a partial copy on failure, then delete the staging object (an orphan one is swept by
  // deleteAsset). No DB transaction is open across these storage calls.
  let claimed = false;
  let final: ObjectStat;
  try {
    const result = await materializeStagedObject(driver, {
      stagingKey,
      finalKey: version.object_key,
      // Over the presigned limit (#505): the helper deletes the staged object and throws before
      // the claim or the copy, so nothing reaches the final key and the version is not claimed.
      maxBytes: env.BIN_PRESIGNED_MAX_FILE_SIZE_BYTES,
      beforeCopy: async (staged) => {
        // 2. Claim. Only one completion may write the final key.
        const rows = await db
          .update(binAssetVersions)
          .set({ size: staged.size, integrity: staged.integrity })
          .where(and(eq(binAssetVersions.id, versionId), isNull(binAssetVersions.integrity)))
          .returning({ id: binAssetVersions.id });
        if (rows.length === 0) throw new ConflictError('This version has already been completed');
        claimed = true;
      },
    });
    if (result.outcome === 'not_staged') {
      throw new ConflictError('Uploaded object not found in storage. Was the PUT completed?');
    }
    final = result.final;
  } catch (err) {
    // Release the claim so the client can retry (the helper already removed any partial copy).
    if (claimed) {
      await db
        .update(binAssetVersions)
        .set({ size: 0, integrity: null })
        .where(eq(binAssetVersions.id, versionId));
    }
    if (err instanceof StagedObjectChangedError) {
      throw new ConflictError('The upload changed while it was being completed. Complete it again.');
    }
    if (err instanceof StagedObjectTooLargeError) {
      throw new FileTooLargeError(err.size, err.maxBytes);
    }
    if (err instanceof StagedObjectNotLandedError || err instanceof StagedCopyUnsupportedError) {
      throw new StorageError(err.message);
    }
    throw err;
  }

  const finalizedVersion = await db
    .update(binAssetVersions)
    .set({ size: final.size, integrity: final.integrity })
    .where(eq(binAssetVersions.id, versionId))
    .returning();

  const updatedAsset = await db
    .update(binAssets)
    .set({
      current_version_id: versionId,
      object_key: version.object_key,
      size: final.size,
      integrity: final.integrity,
      content_type: version.content_type,
      scan_status: 'pending',
      // New bytes get a fresh set of scan attempts and storage-cap recoveries (#482, #490).
      scan_attempts: 0,
      scan_next_attempt_at: null,
      scan_recoveries: 0,
      // New bytes invalidate any prior proxy/poster — the worker re-derives them.
      transcode_status: 'pending',
      proxy_object_key: null,
      poster_object_key: null,
      proxy_content_type: null,
      duration_sec: null,
    })
    .where(eq(binAssets.id, version.asset_id))
    .returning();

  return { version: finalizedVersion[0]!, asset: updatedAsset[0]! };
}

// ---------------------------------------------------------------------------
// Proxied upload/serve (Bin master §9.2/§9.3 fallback path)
//
// Presigned PUT/GET hands the browser a URL pointing straight at the storage
// provider. That only works when the provider endpoint is reachable from the
// browser. The bundled local MinIO is on the internal docker network with no
// public/host-mapped endpoint (S3_ENDPOINT=http://minio:9000), so the suite has
// always proxied bytes through the service for the bootstrap provider — see
// apps/api POST /upload + GET /files/* (AB-2, D-7). Bin mirrors that: these are
// the default upload/serve paths the SPA uses; the presigned routes above stay
// for deployments that configure a browser-reachable provider endpoint.
// ---------------------------------------------------------------------------

/**
 * Proxied upload: stream bytes through the service to the active driver, then
 * finalize the version (stat + advance current_version_id + scan_status pending)
 * in one call. Equivalent to presignVersionUpload + the client PUT +
 * completeVersion, but the bytes traverse the API so no browser-reachable
 * provider endpoint is required.
 *
 * `trustedDerived` is for bytes the server produced itself from an asset that was
 * already clean (the structured-data editor's re-serialization, D-8): the version
 * is marked clean in the SAME statement that makes it current. A separate
 * follow-up UPDATE could only be guarded by scan_status, and a raw upload
 * completed between the two statements would then be marked clean unscanned
 * (#489, the #484 pattern). Never set it for user-supplied bytes.
 */
export async function uploadVersionBytes(
  assetId: string,
  orgId: string,
  userId: string,
  body: Buffer,
  opts: { filename?: string; content_type?: string; trustedDerived?: boolean } = {},
) {
  const asset = await getAsset(assetId, orgId);
  const driver = getMediaDriver();
  const contentType = opts.content_type ?? asset.content_type ?? 'application/octet-stream';
  const filename = opts.filename ?? asset.name;
  const versionUuid = randomUUID();
  const objectKey = buildBinObjectKey(orgId, assetId, versionUuid, filename);

  // put() resolving means the bytes landed, and it reports their size and integrity. A second
  // HEAD here would let a storage blip between the write and the read fail a completed upload,
  // answer 500 and orphan the object under a key no row references (#480).
  const stat = await driver.put(objectKey, body, { contentType, size: body.length });

  const nextNumber = await nextVersionNumber(assetId);
  const inserted = await db
    .insert(binAssetVersions)
    .values({
      id: versionUuid,
      asset_id: assetId,
      version_number: nextNumber,
      binding_id: null,
      object_key: objectKey,
      size: stat.size,
      integrity: stat.integrity,
      content_type: contentType,
      uploaded_by: userId,
    })
    .returning();

  const updatedAsset = await db
    .update(binAssets)
    .set({
      current_version_id: versionUuid,
      object_key: objectKey,
      size: stat.size,
      integrity: stat.integrity,
      content_type: contentType,
      scan_status: opts.trustedDerived === true ? 'clean' : 'pending',
      // New bytes get a fresh set of scan attempts and storage-cap recoveries (#482, #490).
      scan_attempts: 0,
      scan_next_attempt_at: null,
      scan_recoveries: 0,
      // New bytes invalidate any prior proxy/poster — the worker re-derives them.
      transcode_status: 'pending',
      proxy_object_key: null,
      poster_object_key: null,
      proxy_content_type: null,
      duration_sec: null,
    })
    .where(eq(binAssets.id, assetId))
    .returning();

  return { version: inserted[0]!, asset: updatedAsset[0]! };
}

// A served representation of an asset: the canonical bytes, or a worker-derived
// web-friendly proxy / poster (transcode follow-up). Proxy/poster are served via
// /assets/:id/raw?variant=proxy|poster; the player prefers them and falls back
// to the original on 404.
export type ServeVariant = 'original' | 'proxy' | 'poster';

type AssetRow = Awaited<ReturnType<typeof getAsset>>;

/**
 * Caller context for the serving gate. Resolved by the route handler from the
 * authenticated user + effective org policy:
 *   - acknowledgeRisk: the caller passed ?acknowledge_risk=true
 *   - canOverride:     caller is a SuperUser or org owner/admin
 *   - allowUnscanned:  the effective org "work before scan completes" policy
 */
export interface ServeOpts {
  acknowledgeRisk?: boolean;
  canOverride?: boolean;
  allowUnscanned?: boolean;
}

/**
 * Whether the version whose bytes this asset row serves (current_version_id, read in the same row
 * as object_key and the proxy/poster keys) carries a scan override (#495). The override is the
 * version's own, never the asset's: an override granted for one upload does not cover the next.
 */
async function currentVersionOverridden(asset: AssetRow): Promise<boolean> {
  if (!asset.current_version_id) return false;
  const rows = await db
    .select({ scan_override_at: binAssetVersions.scan_override_at })
    .from(binAssetVersions)
    .where(and(eq(binAssetVersions.id, asset.current_version_id), eq(binAssetVersions.asset_id, asset.id)))
    .limit(1);
  return rows[0]?.scan_override_at != null;
}

/**
 * Scan gate (§9.3). Servable when:
 *   - scan_status is readable under BIN_SERVE_READ_POLICY (clean/skipped,
 *     the shared rule in @bigbluebam/shared, #497); OR
 *   - the served version has its own scan override (false-positive clear,
 *     bin_asset_versions.scan_override_at, #495) — anyone; OR
 *   - pending/error AND the caller acknowledged the risk AND (the org allows
 *     unscanned access OR the caller is admin/SuperUser); OR
 *   - infected AND the caller is admin/SuperUser AND acknowledged the risk
 *     (transient inspection only — regular users never reach infected).
 * Otherwise a 409 ConflictError. See the plan's serving-gate diagram.
 *
 * bin_assets.scan_override_at is NOT consulted: it is a deprecated mirror (0383).
 */
async function assertServable(asset: AssetRow, opts: ServeOpts = {}): Promise<void> {
  const status = asset.scan_status;
  if (binVerdictReadable(status, BIN_SERVE_READ_POLICY)) return;
  if (await currentVersionOverridden(asset)) return;

  const ack = opts.acknowledgeRisk === true;
  if (status === 'pending' || status === 'error') {
    if (ack && (opts.allowUnscanned === true || opts.canOverride === true)) return;
  } else if (status === 'infected') {
    if (ack && opts.canOverride === true) return;
  }
  throw new ConflictError(`Asset is not servable (scan status: ${status})`);
}

/** Resolve the object key + content type for a variant. Throws NotFoundError if
 *  the requested artifact does not exist (no bytes yet, or no proxy/poster). */
function resolveServeTarget(
  asset: AssetRow,
  variant: ServeVariant,
): { objectKey: string; contentType: string } {
  if (variant === 'proxy') {
    if (!asset.proxy_object_key) throw new NotFoundError('No proxy available for this asset');
    return {
      objectKey: asset.proxy_object_key,
      contentType: asset.proxy_content_type ?? 'application/octet-stream',
    };
  }
  if (variant === 'poster') {
    if (!asset.poster_object_key) throw new NotFoundError('No poster available for this asset');
    return {
      objectKey: asset.poster_object_key,
      contentType: asset.poster_object_key.endsWith('.png') ? 'image/png' : 'image/jpeg',
    };
  }
  if (!asset.current_version_id || !asset.object_key) {
    throw new NotFoundError('Asset has no uploaded content yet');
  }
  return { objectKey: asset.object_key, contentType: asset.content_type ?? 'application/octet-stream' };
}

/**
 * Proxied serve: stream an asset variant through the service. Gated on
 * scan_status exactly like presignAssetDownload (§9.3): only `clean`/`skipped`
 * assets are served.
 */
export async function streamAssetDownload(
  assetId: string,
  orgId: string,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; filename: string }> {
  const asset = await getAsset(assetId, orgId);
  await assertServable(asset, opts);
  const { objectKey, contentType } = resolveServeTarget(asset, variant);
  const r = await getMediaDriver().getStream(objectKey);
  return { stream: r.stream, contentType: contentType || r.contentType, size: r.size, filename: asset.name };
}

/** Whether the active media driver can serve byte ranges (video/audio seeking). */
export function hasRangeSupport(): boolean {
  return typeof getMediaDriver().getRange === 'function';
}

/** Total size + content type of an asset variant (scan-gated), used to compute
 *  Range windows without buffering the object. */
export async function statServable(
  assetId: string,
  orgId: string,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ total: number; contentType: string; filename: string }> {
  const asset = await getAsset(assetId, orgId);
  await assertServable(asset, opts);
  const { objectKey, contentType } = resolveServeTarget(asset, variant);
  const stat = await getMediaDriver().stat(objectKey);
  if (!stat) throw new NotFoundError('Object not found in storage');
  return { total: stat.size, contentType, filename: asset.name };
}

/**
 * Partial (HTTP Range) serve of an asset variant, for media seeking. Same scan
 * gate as streamAssetDownload (§9.3). Returns the byte range plus the object's
 * total size so the route can emit a 206 with Content-Range.
 */
export async function streamAssetRange(
  assetId: string,
  orgId: string,
  start: number,
  end: number,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; total: number; filename: string }> {
  const asset = await getAsset(assetId, orgId);
  await assertServable(asset, opts);
  const { objectKey, contentType } = resolveServeTarget(asset, variant);
  const driver = getMediaDriver();
  if (!driver.getRange) {
    throw new StorageError('Active media provider does not support range reads');
  }
  const r = await driver.getRange(objectKey, start, end);
  return { stream: r.stream, contentType: contentType || r.contentType, size: r.size, total: r.total, filename: asset.name };
}

export interface PresignedDownload {
  object_key: string;
  download_url: string;
  expires_in: number;
}

/**
 * Presigned GET for an asset's current version. Serving is gated on scan_status
 * (Bin master §9.3): only `clean` / `skipped` assets are served; a `pending` /
 * `infected` / `error` asset returns a scan-state error instead of a URL.
 */
export async function presignAssetDownload(
  assetId: string,
  orgId: string,
  opts: ServeOpts = {},
): Promise<PresignedDownload> {
  const asset = await getAsset(assetId, orgId);
  if (!asset.current_version_id || !asset.object_key) {
    throw new NotFoundError('Asset has no uploaded content yet');
  }
  await assertServable(asset, opts);
  const driver = getMediaDriver();
  if (!driver.presignGet) {
    throw new StorageError('Active media provider does not support presigned reads');
  }
  const url = await driver.presignGet(asset.object_key, env.PRESIGN_GET_TTL_SECONDS);
  return {
    object_key: asset.object_key,
    download_url: url,
    expires_in: env.PRESIGN_GET_TTL_SECONDS,
  };
}
