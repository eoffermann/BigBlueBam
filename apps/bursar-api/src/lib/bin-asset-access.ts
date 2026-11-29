// Bin asset access - checked at attach AND at read (spec 5.8).
//
// bin_assets uses org_id, and org-scoping ALONE is insufficient: Bin has private and
// project-scoped assets, so a member who cannot see a private asset could still put its uuid
// in bin_asset_id and get its verbatim text into Bursar as cited spans. So every read of a Bin
// asset by Bursar passes FOUR checks, and any failure is a 404 (never 403) so existence is not
// confirmable:
//
//   1. can_access('bin.asset', asker, asset) via the shared visibility-client (fail-closed);
//   2. asset.org_id === the acting org (defence in depth);
//   3. THE VERSION'S OWN scan_status === 'clean' (isBinVersionReadable, #493);
//   4. the asset exists at all.
//
// AT ATTACH, assertBinAssetReadable resolves and PINS the current_version_id onto the
// referencing bursar_requests row, so the exact bytes are frozen.
//
// AT READ, reassertBinAssetReadableForRead re-checks org and THE PINNED VERSION's own verdict
// IMMEDIATELY before the byte read and reads that version. Parsing is async, so between attach
// and parse the verdict can flip, visibility can flip to private, and current_version_id can
// advance to different bytes. The asset-level scan_status describes only the CURRENT version, so
// it is never what judges a pinned read (#493). A failed re-assertion lands `blocked` and never
// parses. The worker jobs (bursar-parse-offer, bursar-derive-scope) run the same shared check
// (isBinVersionReadable from @bigbluebam/shared) on the rows they read.
//
// The module is dependency-injected (asset + version loaders + access checker) so the refusal
// cases are unit-testable without a live DB or a live can_access endpoint. This file is
// deliberately PURE - it imports neither env nor db - so the unit test can load it without booting
// the env (which process.exits when the service env vars are absent). The production factories
// that need db + env + the visibility client live in bin-asset-access.db.ts.

import { BURSAR_BIN_READ_POLICY, isBinVersionReadable } from '@bigbluebam/shared';
import { AssetAccessError } from './errors.js';

export interface BinAssetRow {
  id: string;
  org_id: string;
  scan_status: string;
  current_version_id: string | null;
}

/** A bin_asset_versions row: which asset it belongs to, and the AV verdict for its bytes. */
export interface BinVersionRow {
  id: string;
  asset_id: string;
  /** null: no verdict was ever recorded for this version (superseded before 0382). */
  scan_status: string | null;
}

/** Loads a bin_assets row by id, WITHOUT an org predicate, so a cross-org row is still
 *  returned and then rejected on the org-equality check (which is what proves the cross-org
 *  case fails rather than silently 404ing as "not found in my org"). */
export type BinAssetLoader = (assetId: string) => Promise<BinAssetRow | null>;

/** Loads a bin_asset_versions row by id (no org predicate; the version's asset is checked). */
export type BinVersionLoader = (versionId: string) => Promise<BinVersionRow | null>;

/** Confirms the asker may see (entityType, entityId). Fail-closed. */
export type AccessChecker = (
  askerUserId: string,
  entityType: string,
  entityId: string,
) => Promise<boolean>;

export interface BinAssetAccessDeps {
  loadAsset: BinAssetLoader;
  loadVersion: BinVersionLoader;
  canAccess: AccessChecker;
}

/** The shared check, on the asset row and the version row that is about to be pinned or read. */
async function versionReadable(
  deps: BinAssetAccessDeps,
  asset: BinAssetRow,
  orgId: string,
  versionId: string,
): Promise<boolean> {
  const version = await deps.loadVersion(versionId);
  return isBinVersionReadable(
    {
      asset_id: asset.id,
      asset_org_id: asset.org_id,
      version_id: version?.id ?? null,
      version_asset_id: version?.asset_id ?? null,
      version_scan_status: version?.scan_status ?? null,
    },
    { orgId, assetId: asset.id, versionId },
    BURSAR_BIN_READ_POLICY,
  );
}

/**
 * The pure four-check gate. Returns the resolved current_version_id to PIN on success; throws
 * AssetAccessError (mapped to 404) on ANY failure. Writes nothing.
 *
 * Order is deliberate: existence, then org equality, then can_access, then the scan verdict. The
 * can_access probe is the network hop, so the two cheap local rejections (missing / wrong-org)
 * short-circuit before it, and no cross-tenant asker/asset pair is ever sent to the resolver.
 */
export async function assertBinAssetReadable(
  deps: BinAssetAccessDeps,
  actingUserId: string,
  orgId: string,
  assetId: string,
): Promise<{ bin_asset_version_id: string }> {
  const asset = await deps.loadAsset(assetId);
  // 4. exists
  if (!asset) throw new AssetAccessError();
  // 2. org equality (defence in depth) - the cross-org case dies here.
  if (asset.org_id !== orgId) throw new AssetAccessError();
  // 1. visibility preflight - the private-same-org case dies here.
  const allowed = await deps.canAccess(actingUserId, 'bin.asset', assetId);
  if (!allowed) throw new AssetAccessError();
  // A clean asset with no materialized version cannot be read: refuse rather than pin null.
  if (!asset.current_version_id) throw new AssetAccessError();
  // 3. the verdict of the version being pinned - the unscanned / infected case dies here.
  if (!(await versionReadable(deps, asset, orgId, asset.current_version_id))) throw new AssetAccessError();
  return { bin_asset_version_id: asset.current_version_id };
}

/**
 * The read-time re-assertion. Re-checks org equality and THE PINNED VERSION's own clean verdict
 * immediately before the byte read. Returns the version id to read; throws on any failure so the
 * caller lands `blocked` and never parses.
 *
 * The pinned version is authoritative: even if current_version_id has advanced, this returns
 * the pinned id (the bytes Bursar was granted access to and froze at attach), never the newer
 * bytes, and judges it by its own verdict, never the asset's (which describes the newer bytes).
 */
export async function reassertBinAssetReadableForRead(
  deps: BinAssetAccessDeps,
  orgId: string,
  assetId: string,
  pinnedVersionId: string,
): Promise<{ bin_asset_version_id: string }> {
  const asset = await deps.loadAsset(assetId);
  if (!asset) throw new AssetAccessError();
  if (asset.org_id !== orgId) throw new AssetAccessError();
  if (!pinnedVersionId) throw new AssetAccessError();
  if (!(await versionReadable(deps, asset, orgId, pinnedVersionId))) throw new AssetAccessError();
  // Read the pinned bytes, NOT current_version_id, even if the asset has since advanced.
  return { bin_asset_version_id: pinnedVersionId };
}
