// The read permission behind each can_access entity type.
//
// A satellite app's read routes enforce a catalog read id
// (requireCan('<app>.<resource>.get')), so the built-in role defaults decide
// whether a role reads the app at all: the Guest group holds no Brief,
// Beacon, Board or Bond id. The can_access preflight (visibility.service.ts)
// answers "may this user read this entity", so after the entity's own
// visibility rule allows it, the asker's role must also hold the id the
// entity's read route enforces. Otherwise a guest would be told it may read
// an organization-visible document that GET /documents/:id refuses, and the
// Banter Feed, agent posts and task-link titles that trust the preflight
// would show it.
//
// Add an entity type here when its app's read routes enforce their read id.

import { resolve as resolvePermission } from '@bigbluebam/permissions';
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
 * Whether the user's role in `orgId` holds `permissionId`, decided by the
 * same resolver the satellites' requireCan asks. As with requireCan, only
 * BBB_PERMISSIONS_ENFORCE=on refuses: in 'off' and 'warn' the satellite
 * routes let every caller through, and so does this.
 */
export async function askerHoldsReadPermission(
  userId: string,
  orgId: string,
  permissionId: string,
): Promise<boolean> {
  if (env.BBB_PERMISSIONS_ENFORCE !== 'on') return true;
  const scope = { org_id: orgId, project_id: null };
  const ctx = await loadPermissionContextForUser(userId, scope);
  if (!ctx) return false;
  return resolvePermission(ctx, permissionId, scope).decision === 'allow';
}
