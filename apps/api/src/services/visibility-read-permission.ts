// The read permission behind each can_access entity type.
//
// A satellite app's read routes enforce a catalog read id
// (requireCan('<app>.<resource>.get')), so the built-in role defaults decide
// whether a role reads the app at all: the Guest group holds no Brief,
// Beacon, Board or Bond id. The can_access preflight (visibility.service.ts)
// answers "may this user read this entity", so after the entity's own
// visibility rule allows it, the asker's role must also hold the id the
// entity's read route enforces: the org-viewer floor in every enforcement
// mode, and the read id itself in 'on'. Otherwise a guest would be told it
// may read an organization-visible document that GET /documents/:id
// refuses, and the Banter Feed and agent posts that trust the preflight
// would show it. Task-link titles (task-links.service.ts) are stamped only
// when this preflight allows the user who saved the link.
//
// Add an entity type here when its app's read routes enforce their read id.

import { hasOrgRole, resolve as resolvePermission } from '@bigbluebam/permissions';
import { env } from '../env.js';
import { loadPermissionContextForUser } from './permissions.service.js';

/** can_access entity type -> the read id its app's detail route enforces. */
export const ENTITY_READ_PERMISSION: Readonly<Record<string, string>> = Object.freeze({
  'brief.document': 'brief.document.get',
  'beacon.entry': 'beacon.beacon.get',
  'board.board': 'board.board.get',
  'bond.deal': 'bond.deal.get',
  'bond.contact': 'bond.contact.get',
  'bond.company': 'bond.company.get',
});

/**
 * Whether the asker may use the read route behind `permissionId` in
 * `orgId`, with the gate the satellite read routes put on it:
 *   - an org viewer or higher (`role`, the asker's role in orgId), in every
 *     enforcement mode, as their requireOrgRole('viewer') decides; then
 *   - the role holds `permissionId`, decided by the same resolver the
 *     satellites' requireCan asks. As with requireCan, only
 *     BBB_PERMISSIONS_ENFORCE=on refuses on this step.
 */
export async function askerHoldsReadPermission(
  userId: string,
  orgId: string,
  role: string | null | undefined,
  permissionId: string,
): Promise<boolean> {
  if (!hasOrgRole({ role }, 'viewer')) return false;
  if (env.BBB_PERMISSIONS_ENFORCE !== 'on') return true;
  const scope = { org_id: orgId, project_id: null };
  const ctx = await loadPermissionContextForUser(userId, scope);
  if (!ctx) return false;
  return resolvePermission(ctx, permissionId, scope).decision === 'allow';
}
