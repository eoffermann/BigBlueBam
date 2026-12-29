import { eq, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bayAssets, bayAssetVersions } from '../db/schema/index.js';
import { assertBinAssetAccessible } from '../lib/bin-asset-ref.js';
import { getAsset } from './asset.service.js';
import { NotFoundError } from './errors.js';

export interface CreateVersionInput {
  bin_asset_id?: string | null;
  bin_version_id?: string | null;
  media_meta?: Record<string, unknown>;
}

export async function listVersions(assetId: string, orgId: string) {
  await getAsset(assetId, orgId);
  return db
    .select()
    .from(bayAssetVersions)
    .where(eq(bayAssetVersions.asset_id, assetId))
    .orderBy(desc(bayAssetVersions.version_number));
}

/**
 * Resolve a version by id, org-scoped via a join through bay_assets. Throws
 * NotFoundError if the version does not exist or belongs to another org.
 */
export async function getVersion(versionId: string, orgId: string) {
  const rows = await db
    .select({ version: bayAssetVersions, asset_org: bayAssets.org_id })
    .from(bayAssetVersions)
    .innerJoin(bayAssets, eq(bayAssets.id, bayAssetVersions.asset_id))
    .where(eq(bayAssetVersions.id, versionId))
    .limit(1);
  const row = rows[0];
  if (!row || row.asset_org !== orgId) throw new NotFoundError('Version not found');
  return row.version;
}

async function nextVersionNumber(assetId: string): Promise<number> {
  const rows = await db
    .select({ n: bayAssetVersions.version_number })
    .from(bayAssetVersions)
    .where(eq(bayAssetVersions.asset_id, assetId))
    .orderBy(desc(bayAssetVersions.version_number))
    .limit(1);
  return (rows[0]?.n ?? 0) + 1;
}

/**
 * Mint a new immutable version for an asset. Assigns the next monotonic
 * version_number, records the Bin asset/version holding the canonical bytes,
 * and advances the asset's denormalized current_version_id.
 */
export async function createVersion(
  assetId: string,
  orgId: string,
  userId: string,
  input: CreateVersionInput,
  role = 'member',
) {
  await getAsset(assetId, orgId);

  // A version may only point at a Bin file in this org that the caller can
  // see (and a Bin version of that file). The same read returns the Bin probe
  // metadata (Bay FBX §3, §9): when the bin asset has already been probed
  // (e.g. re-versioning a model), merge its media_meta as the base so the
  // player reads bounds/counts/animations without a byte round-trip; any
  // client-supplied fields win. On first upload the probe usually has not run
  // yet, so this is empty and the bin-model-process worker propagates it later.
  let baseMeta: Record<string, unknown> = {};
  if (input.bin_asset_id) {
    const ref = await assertBinAssetAccessible(
      input.bin_asset_id,
      { id: userId, org_id: orgId, role },
      input.bin_version_id,
    );
    if (ref.media_meta) baseMeta = ref.media_meta;
  } else if (input.bin_version_id) {
    throw new NotFoundError('Bin version not found');
  }

  const nextNumber = await nextVersionNumber(assetId);

  const inserted = await db
    .insert(bayAssetVersions)
    .values({
      asset_id: assetId,
      version_number: nextNumber,
      bin_asset_id: input.bin_asset_id ?? null,
      bin_version_id: input.bin_version_id ?? null,
      media_meta: { ...baseMeta, ...(input.media_meta ?? {}) },
      uploaded_by: userId,
    })
    .returning();
  const version = inserted[0]!;

  const updatedAsset = await db
    .update(bayAssets)
    .set({ current_version_id: version.id })
    .where(eq(bayAssets.id, assetId))
    .returning();

  return { version, asset: updatedAsset[0]! };
}
