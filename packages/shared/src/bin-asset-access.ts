// Bin asset visibility rule (Bin master design doc §9.4).
//
// One definition, shared by bin-api (every list, read, serve, data, WS and
// write path) and the platform visibility preflight in apps/api
// (can_access for entity_type 'bin.asset'), so the two cannot drift.
//
//   - org-scoped: an asset in another org is not found.
//   - visibility 'private': the creator (created_by) only. Org admins and
//     owners do not see other people's private files.
//   - otherwise, when project_id is set: a member of that project, or an org
//     admin/owner.
//   - otherwise ('organization', or 'project' with no project): any member of
//     the org.
//
// Whether the viewer's role may read Bin at all is not decided here: it is
// the read permission (bin.asset.get, bin.asset.list, ...) from the org's
// role defaults and account overrides. bin-api enforces it with requireCan
// before this rule runs, and the visibility preflight checks the same id
// after it (apps/api/src/services/visibility-read-permission.ts). The built-in
// Guest role holds none of those ids, so a guest reads no Bin asset.

export type BinAssetVisibility = 'organization' | 'project' | 'private';

export const BIN_ASSET_VISIBILITIES: readonly BinAssetVisibility[] = [
  'organization',
  'project',
  'private',
];

export interface BinAssetAccessFacts {
  org_id: string;
  project_id: string | null;
  created_by: string;
  visibility: string;
}

export interface BinAssetViewer {
  id: string;
  org_id: string;
  /** Org role: owner | admin | member | viewer | guest. */
  role: string;
}

export type BinAssetAccessResult =
  | { allowed: true; reason: 'ok' }
  | { allowed: false; reason: 'not_found' | 'bin_private_not_owner' | 'not_project_member' };

/** Org roles that see every non-private, project-scoped asset in their org. */
export function isBinOrgAdminRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Decide whether `viewer` may see `asset`. `isProjectMember` is only called
 * for a non-private, project-scoped asset viewed by a non-admin, so callers
 * that already know the viewer's project ids can answer it synchronously.
 */
export async function evaluateBinAssetAccess(
  asset: BinAssetAccessFacts,
  viewer: BinAssetViewer,
  isProjectMember: (projectId: string) => boolean | Promise<boolean>,
): Promise<BinAssetAccessResult> {
  if (asset.org_id !== viewer.org_id) return { allowed: false, reason: 'not_found' };
  if (asset.visibility === 'private') {
    return asset.created_by === viewer.id
      ? { allowed: true, reason: 'ok' }
      : { allowed: false, reason: 'bin_private_not_owner' };
  }
  if (asset.project_id) {
    if (isBinOrgAdminRole(viewer.role)) return { allowed: true, reason: 'ok' };
    return (await isProjectMember(asset.project_id))
      ? { allowed: true, reason: 'ok' }
      : { allowed: false, reason: 'not_project_member' };
  }
  return { allowed: true, reason: 'ok' };
}
