// Bay public-review media serving.
//
// The authenticated Bay player streams Bin media through Bin's own scan-gated
// /raw proxy (which requires a session). Public guests have no session, so for
// the /bay/r#<token> surface Bay streams the canonical bytes itself: it reads the
// bin_assets row (shared DB) for the object key + scan status, then streams from
// the same object store via the shared @bigbluebam/storage driver. Access is
// authorized upstream by a valid, unexpired, unrevoked review link (its media
// ticket, lib/review-token.ts).
//
// Only clean/skipped versions, or a version an admin overrode, are ever served
// (BIN_SERVE_READ_POLICY, the same shared rule Bin's own §9.3 gate uses, #497).

import { BIN_SERVE_READ_POLICY, type BinVersionScanRow, isBinVersionReadable } from '@bigbluebam/shared';
import { requireEnvBootstrapDriver, type StorageDriver } from '@bigbluebam/storage';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { env } from '../env.js';

export type ServeVariant = 'original' | 'proxy' | 'poster';

/** The shared, memoized env-driven driver (issue #164). */
function getDriver(): StorageDriver {
  return requireEnvBootstrapDriver(env);
}

/** The asset row (the keys Bay streams) joined to the version those keys belong to. */
interface BinAssetMediaRow extends BinVersionScanRow {
  current_version_id: string | null;
  object_key: string;
  content_type: string | null;
  proxy_object_key: string | null;
  poster_object_key: string | null;
  proxy_content_type: string | null;
}

// orgId is required and applied: bay-api reads Bin's table and object store
// directly, with no bin-api boundary to enforce Bin's org gate. On the public
// review surface the caller has no identity, so the org comes from the review
// link itself (bay_review_links.org_id): a link only serves its own org's bytes.
//
// The verdict and the override come from the CURRENT version's own row (#495), joined on the
// current_version_id read in the same row as the object keys, so they describe exactly the bytes
// streamed. bin_assets.scan_override_at is a deprecated mirror and is not read.
async function getBinAssetMedia(binAssetId: string, orgId: string): Promise<BinAssetMediaRow | null> {
  const raw = await db.execute(sql`
    SELECT a.id AS asset_id, a.org_id AS asset_org_id, a.current_version_id,
           a.object_key, a.content_type,
           a.proxy_object_key, a.poster_object_key, a.proxy_content_type,
           v.id AS version_id, v.asset_id AS version_asset_id,
           v.scan_status AS version_scan_status, v.scan_override_at AS version_scan_override_at
    FROM bin_assets a
    LEFT JOIN bin_asset_versions v ON v.id = a.current_version_id
    WHERE a.id = ${binAssetId} AND a.org_id = ${orgId} LIMIT 1
  `);
  const list = (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as BinAssetMediaRow[];
  return list[0] ?? null;
}

/** Resolve the object key + content type for a variant, applying the scan gate.
 *  Returns null when the asset is missing, not servable, or the variant artifact
 *  doesn't exist (the caller maps null to 404). */
function resolveTarget(
  row: BinAssetMediaRow,
  binAssetId: string,
  orgId: string,
  variant: ServeVariant,
): { objectKey: string; contentType: string } | null {
  // Guest links are anonymous (no session/role/policy), so only the two
  // safe-by-default states OR an admin override recorded on this exact version
  // (false-positive clear) extend servability here. Risk-ack and admin-inspect
  // deliberately do NOT apply on the guest path.
  //
  // Bay serves the asset's CURRENT bytes (object_key and its proxy/poster). They are judged by the
  // one shared rule (#493) on the current version's own verdict and override (#495), so an
  // override granted for an earlier upload never serves a later one.
  if (!row.current_version_id) return null;
  const servable = isBinVersionReadable(
    row,
    { orgId, assetId: binAssetId, versionId: row.current_version_id },
    BIN_SERVE_READ_POLICY,
  );
  if (!servable) return null;
  if (variant === 'proxy') {
    if (!row.proxy_object_key) return null;
    return {
      objectKey: row.proxy_object_key,
      contentType: row.proxy_content_type ?? 'application/octet-stream',
    };
  }
  if (variant === 'poster') {
    if (!row.poster_object_key) return null;
    return {
      objectKey: row.poster_object_key,
      contentType: row.poster_object_key.endsWith('.png') ? 'image/png' : 'image/jpeg',
    };
  }
  if (!row.object_key) return null;
  return { objectKey: row.object_key, contentType: row.content_type ?? 'application/octet-stream' };
}

export function hasRangeSupport(): boolean {
  return typeof getDriver().getRange === 'function';
}

export async function statBinMedia(
  binAssetId: string,
  orgId: string,
  variant: ServeVariant,
): Promise<{ total: number; contentType: string } | null> {
  const row = await getBinAssetMedia(binAssetId, orgId);
  if (!row) return null;
  const target = resolveTarget(row, binAssetId, orgId, variant);
  if (!target) return null;
  const stat = await getDriver().stat(target.objectKey);
  if (!stat) return null;
  return { total: stat.size, contentType: target.contentType };
}

export async function streamBinMedia(
  binAssetId: string,
  orgId: string,
  variant: ServeVariant,
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number } | null> {
  const row = await getBinAssetMedia(binAssetId, orgId);
  if (!row) return null;
  const target = resolveTarget(row, binAssetId, orgId, variant);
  if (!target) return null;
  const r = await getDriver().getStream(target.objectKey);
  return { stream: r.stream, contentType: target.contentType || r.contentType, size: r.size };
}

export async function rangeBinMedia(
  binAssetId: string,
  orgId: string,
  variant: ServeVariant,
  start: number,
  end: number,
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; total: number } | null> {
  const row = await getBinAssetMedia(binAssetId, orgId);
  if (!row) return null;
  const target = resolveTarget(row, binAssetId, orgId, variant);
  if (!target) return null;
  const driver = getDriver();
  if (!driver.getRange) return null;
  const r = await driver.getRange(target.objectKey, start, end);
  return { stream: r.stream, contentType: target.contentType || r.contentType, size: r.size, total: r.total };
}
