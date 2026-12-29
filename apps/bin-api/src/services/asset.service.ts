import { randomUUID } from 'node:crypto';
import { and, eq, desc, isNull, sql, type SQL } from 'drizzle-orm';
import {
  BIN_ASSET_VISIBILITIES,
  evaluateBinAssetAccess,
  isBinOrgAdminRole,
  mimeEssence,
  type BinAssetViewer,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { binAssets, binAssetVersions } from '../db/schema/index.js';
import { getMediaDriver, buildBinObjectKey } from '../lib/storage.js';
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

export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/**
 * Who is hard-deleting. An asset's creator may delete it; anyone else needs
 * `canDeleteAny` (an org admin or owner, or a SuperUser).
 */
export interface AssetDeleter {
  id: string;
  canDeleteAny: boolean;
}

/**
 * Bin is a DAM, so it stores any file type (SVG and HTML design assets
 * included); serving makes those safe through the shared userContentHeaders
 * rule. The declared type is still reduced to a single well-formed essence
 * here so a malformed value never reaches storage metadata.
 */
export function storedContentType(raw: string | null | undefined): string {
  return mimeEssence(raw) ?? 'application/octet-stream';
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

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const VISIBILITIES = new Set<string>(BIN_ASSET_VISIBILITIES);

// ---------------------------------------------------------------------------
// Visibility (Bin master §9.4). The rule is evaluateBinAssetAccess in
// @bigbluebam/shared, also used by the platform can_access preflight. Every
// path that reads, serves or changes an asset resolves it through getAsset or
// listAssets with the caller as the viewer, so all of them inherit the rule.
// ---------------------------------------------------------------------------

/** The caller an asset is resolved for: the authenticated user and active org. */
export type AssetViewer = BinAssetViewer;

/** Build the viewer from an authenticated request user. */
export function viewerOf(user: { id: string; org_id: string; role: string }): AssetViewer {
  return { id: user.id, org_id: user.org_id, role: user.role };
}

/**
 * SQL form of the visibility rule, for WHERE clauses over bin_assets. Kept
 * in lockstep with evaluateBinAssetAccess; rows are re-checked in JS after
 * the read (assertVisible / filterVisible) so the two must agree.
 */
export function assetVisibleTo(viewer: AssetViewer): SQL {
  const notPrivate = sql`${binAssets.visibility} <> 'private'`;
  const ownPrivate = sql`(${binAssets.visibility} = 'private' AND ${binAssets.created_by} = ${viewer.id})`;
  if (isBinOrgAdminRole(viewer.role)) {
    return sql`(${ownPrivate} OR ${notPrivate})`;
  }
  return sql`(${ownPrivate} OR (${notPrivate} AND (${binAssets.project_id} IS NULL OR EXISTS (
    SELECT 1 FROM project_memberships pm
    WHERE pm.project_id = ${binAssets.project_id} AND pm.user_id = ${viewer.id}
  ))))`;
}

type AccessFacts = Parameters<typeof evaluateBinAssetAccess>[0];

/**
 * Re-check a row the visibility WHERE clause already admitted. The SQL
 * answered project membership; this confirms the org and private parts of the
 * rule on the row itself.
 */
async function isVisibleRow(row: AccessFacts, viewer: AssetViewer): Promise<boolean> {
  const decision = await evaluateBinAssetAccess(row, viewer, () => true);
  return decision.allowed;
}

export async function listAssets(
  viewer: AssetViewer,
  opts: {
    folder_id?: string | null;
    project_id?: string;
    include_archived?: boolean;
    tag?: string;
  } = {},
) {
  const conditions: SQL[] = [eq(binAssets.org_id, viewer.org_id), assetVisibleTo(viewer)];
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
  const rows = await db
    .select()
    .from(binAssets)
    .where(and(...conditions))
    .orderBy(desc(binAssets.created_at));
  const visible: typeof rows = [];
  for (const row of rows) {
    if (await isVisibleRow(row, viewer)) visible.push(row);
  }
  return visible;
}

/**
 * Resolve one asset for `viewer`. An asset in another org, or one the viewer
 * may not see under the visibility rule, is reported as not found so its
 * existence does not leak.
 */
export async function getAsset(id: string, viewer: AssetViewer) {
  const rows = await db
    .select()
    .from(binAssets)
    .where(and(eq(binAssets.id, id), eq(binAssets.org_id, viewer.org_id), assetVisibleTo(viewer)))
    .limit(1);
  const row = rows[0];
  if (!row || !(await isVisibleRow(row, viewer))) throw new NotFoundError('Asset not found');
  return row;
}

/**
 * A project-scoped asset must name a project in the caller's org that the
 * caller can work in (a member, or an org admin/owner), and 'project'
 * visibility needs a project to be scoped to.
 */
async function assertProjectPlacement(
  input: Pick<CreateAssetInput, 'project_id' | 'visibility'>,
  viewer: AssetViewer,
): Promise<void> {
  if (input.visibility === 'project' && !input.project_id) {
    throw new ValidationError("visibility 'project' requires a project_id");
  }
  if (!input.project_id) return;
  const raw = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM project_memberships pm
      WHERE pm.project_id = p.id AND pm.user_id = ${viewer.id}
    ) AS member
    FROM projects p
    WHERE p.id = ${input.project_id} AND p.org_id = ${viewer.org_id}
    LIMIT 1
  `);
  const list = (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] })?.rows ?? [])) as {
    member: boolean;
  }[];
  const project = list[0];
  if (!project) throw new ValidationError('Project not found in this organization');
  if (!project.member && !isBinOrgAdminRole(viewer.role)) {
    throw new ValidationError('You are not a member of that project');
  }
}

export async function createAsset(input: CreateAssetInput, viewer: AssetViewer) {
  const orgId = viewer.org_id;
  const userId = viewer.id;
  await assertProjectPlacement(input, viewer);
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
      content_type: storedContentType(input.content_type),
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
export async function updateAsset(id: string, viewer: AssetViewer, input: UpdateAssetInput) {
  const orgId = viewer.org_id;
  // Only an asset the caller can see may be changed.
  const current = await getAsset(id, viewer);
  const updates: Partial<typeof binAssets.$inferInsert> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.folder_id !== undefined) updates.folder_id = input.folder_id;
  if (input.tags !== undefined) updates.tags = input.tags;
  if (Object.keys(updates).length === 0) {
    // Nothing to change: return the current row.
    return current;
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
export async function listTags(viewer: AssetViewer): Promise<string[]> {
  const result = await db.execute<{ t: string }>(
    sql`SELECT DISTINCT unnest(tags) AS t FROM bin_assets WHERE org_id = ${viewer.org_id} AND archived_at IS NULL AND ${assetVisibleTo(viewer)} ORDER BY t`,
  );
  // db.execute returns an array-like RowList directly (postgres-js); fall back to
  // a { rows } envelope defensively to match the rest of the codebase.
  const rows = Array.isArray(result)
    ? (result as unknown as { t: string }[])
    : ((result as { rows?: { t: string }[] })?.rows ?? []);
  return rows.map((r) => r.t);
}

export async function archiveAsset(id: string, viewer: AssetViewer) {
  const orgId = viewer.org_id;
  await getAsset(id, viewer); // 404 unless the caller can see it
  const rows = await db
    .update(binAssets)
    .set({ archived_at: new Date() })
    .where(and(eq(binAssets.id, id), eq(binAssets.org_id, orgId), isNull(binAssets.archived_at)))
    .returning();
  if (rows.length === 0) {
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
export async function deleteAsset(
  id: string,
  viewer: AssetViewer,
  deleter: AssetDeleter,
): Promise<DeleteAssetResult> {
  const orgId = viewer.org_id;
  const asset = await getAsset(id, viewer); // 404 unless the caller can see it
  if (!deleter.canDeleteAny && asset.created_by !== deleter.id) {
    throw new ForbiddenError('Only the asset creator or an org admin or owner can delete this asset');
  }

  // Gather every object key this asset owns: each version's bytes plus the
  // asset's active/derived keys. De-dupe and drop empties.
  const versionRows = await db
    .select({ object_key: binAssetVersions.object_key })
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
export async function deleteAssets(
  ids: string[],
  viewer: AssetViewer,
  deleter: AssetDeleter,
): Promise<DeleteAssetResult[]> {
  const results: DeleteAssetResult[] = [];
  for (const id of ids) {
    try {
      results.push(await deleteAsset(id, viewer, deleter));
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

export async function listVersions(assetId: string, viewer: AssetViewer) {
  await getAsset(assetId, viewer);
  return db
    .select()
    .from(binAssetVersions)
    .where(eq(binAssetVersions.asset_id, assetId))
    .orderBy(desc(binAssetVersions.version_number));
}

export async function getVersion(versionId: string, viewer: AssetViewer) {
  const rows = await db
    .select({ version: binAssetVersions, asset_org: binAssets.org_id })
    .from(binAssetVersions)
    .innerJoin(binAssets, eq(binAssets.id, binAssetVersions.asset_id))
    .where(eq(binAssetVersions.id, versionId))
    .limit(1);
  const row = rows[0];
  if (!row || row.asset_org !== viewer.org_id) throw new NotFoundError('Version not found');
  // A version is visible exactly when its asset is.
  try {
    await getAsset(row.version.asset_id, viewer);
  } catch (err) {
    if (err instanceof NotFoundError) throw new NotFoundError('Version not found');
    throw err;
  }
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
 */
export async function presignVersionUpload(
  assetId: string,
  viewer: AssetViewer,
  opts: { filename?: string; content_type?: string } = {},
): Promise<PresignedVersionUpload> {
  const orgId = viewer.org_id;
  const userId = viewer.id;
  const asset = await getAsset(assetId, viewer);
  const driver = getMediaDriver();
  if (!driver.presignPut) {
    throw new StorageError('Active media provider does not support presigned uploads');
  }
  const contentType = storedContentType(opts.content_type ?? asset.content_type);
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

  const url = await driver.presignPut(objectKey, env.PRESIGN_PUT_TTL_SECONDS, { contentType });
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
 * Step 2 of upload: the client confirms the PUT landed. stat() the object to
 * verify size/integrity, finalize the version row, advance the asset's
 * current_version_id + active reference shape, and (re)set scan_status='pending'
 * so the (net-new, later slice) AV scan job gates serving.
 */
export async function completeVersion(versionId: string, viewer: AssetViewer) {
  const version = await getVersion(versionId, viewer);
  const driver = getMediaDriver();
  const stat = await driver.stat(version.object_key);
  if (!stat) {
    throw new ConflictError('Uploaded object not found in storage — was the PUT completed?');
  }

  const finalizedVersion = await db
    .update(binAssetVersions)
    .set({ size: stat.size, integrity: stat.integrity })
    .where(eq(binAssetVersions.id, versionId))
    .returning();

  const updatedAsset = await db
    .update(binAssets)
    .set({
      current_version_id: versionId,
      object_key: version.object_key,
      size: stat.size,
      integrity: stat.integrity,
      content_type: version.content_type,
      scan_status: 'pending',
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
 */
export async function uploadVersionBytes(
  assetId: string,
  viewer: AssetViewer,
  body: Buffer,
  opts: { filename?: string; content_type?: string } = {},
) {
  const orgId = viewer.org_id;
  const userId = viewer.id;
  const asset = await getAsset(assetId, viewer);
  const driver = getMediaDriver();
  const contentType = storedContentType(opts.content_type ?? asset.content_type);
  const filename = opts.filename ?? asset.name;
  const versionUuid = randomUUID();
  const objectKey = buildBinObjectKey(orgId, assetId, versionUuid, filename);

  await driver.put(objectKey, body, { contentType, size: body.length });
  const stat = await driver.stat(objectKey);
  if (!stat) {
    throw new StorageError('Upload did not land in storage');
  }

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
      scan_status: 'pending',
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
 * Scan gate (§9.3). Servable when:
 *   - a persistent per-file override is set (false-positive clear) — anyone; OR
 *   - scan_status is clean/skipped; OR
 *   - pending/error AND the caller acknowledged the risk AND (the org allows
 *     unscanned access OR the caller is admin/SuperUser); OR
 *   - infected AND the caller is admin/SuperUser AND acknowledged the risk
 *     (transient inspection only — regular users never reach infected).
 * Otherwise a 409 ConflictError. See the plan's serving-gate diagram.
 */
function assertServable(asset: AssetRow, opts: ServeOpts = {}): void {
  if (asset.scan_override_at) return;
  const status = asset.scan_status;
  if (status === 'clean' || status === 'skipped') return;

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
  viewer: AssetViewer,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; filename: string }> {
  const asset = await getAsset(assetId, viewer);
  assertServable(asset, opts);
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
  viewer: AssetViewer,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ total: number; contentType: string; filename: string }> {
  const asset = await getAsset(assetId, viewer);
  assertServable(asset, opts);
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
  viewer: AssetViewer,
  start: number,
  end: number,
  variant: ServeVariant = 'original',
  opts: ServeOpts = {},
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; total: number; filename: string }> {
  const asset = await getAsset(assetId, viewer);
  assertServable(asset, opts);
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
  viewer: AssetViewer,
  opts: ServeOpts = {},
): Promise<PresignedDownload> {
  const asset = await getAsset(assetId, viewer);
  if (!asset.current_version_id || !asset.object_key) {
    throw new NotFoundError('Asset has no uploaded content yet');
  }
  assertServable(asset, opts);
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
