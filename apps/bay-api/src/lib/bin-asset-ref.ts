// Bay review surfaces point at Bin files (bay_assets.bin_asset_id and
// bay_asset_versions.bin_asset_id / bin_version_id). A Bin reference is only
// accepted when the Bin asset is in the caller's org and the caller can see it
// under the Bin visibility rule (evaluateBinAssetAccess, the same rule bin-api
// and the platform can_access preflight use). Every place that records or
// shares a Bin reference calls assertBinAssetAccessible.

import { sql } from 'drizzle-orm';
import { evaluateBinAssetAccess, type BinAssetViewer } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { NotFoundError } from '../services/errors.js';

export type BayViewer = BinAssetViewer;

function rowsOf<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] })?.rows ?? [])) as T[];
}

interface BinAssetRefRow {
  id: string;
  org_id: string;
  project_id: string | null;
  created_by: string;
  visibility: string;
  media_meta: Record<string, unknown> | null;
}

async function isProjectMember(projectId: string, userId: string): Promise<boolean> {
  const raw = await db.execute(sql`
    SELECT 1 AS ok FROM project_memberships
    WHERE project_id = ${projectId} AND user_id = ${userId}
    LIMIT 1
  `);
  return rowsOf(raw).length > 0;
}

/**
 * Confirm `binAssetId` (and `binVersionId`, when given) is a Bin file the
 * viewer may reference. Throws NotFoundError otherwise, without saying whether
 * the file exists elsewhere. Returns the Bin asset's probe metadata so callers
 * can copy it forward without a second read.
 */
export async function assertBinAssetAccessible(
  binAssetId: string,
  viewer: BayViewer,
  binVersionId?: string | null,
): Promise<{ media_meta: Record<string, unknown> | null }> {
  const raw = await db.execute(sql`
    SELECT id, org_id, project_id, created_by, visibility, media_meta
    FROM bin_assets
    WHERE id = ${binAssetId} AND org_id = ${viewer.org_id}
    LIMIT 1
  `);
  const asset = rowsOf<BinAssetRefRow>(raw)[0];
  if (!asset) throw new NotFoundError('Bin asset not found');
  const decision = await evaluateBinAssetAccess(asset, viewer, (projectId) =>
    isProjectMember(projectId, viewer.id),
  );
  if (!decision.allowed) throw new NotFoundError('Bin asset not found');

  if (binVersionId) {
    const vRaw = await db.execute(sql`
      SELECT id FROM bin_asset_versions
      WHERE id = ${binVersionId} AND asset_id = ${binAssetId}
      LIMIT 1
    `);
    if (rowsOf(vRaw).length === 0) throw new NotFoundError('Bin version not found');
  }
  const meta = asset.media_meta;
  return { media_meta: meta && typeof meta === 'object' ? meta : null };
}
