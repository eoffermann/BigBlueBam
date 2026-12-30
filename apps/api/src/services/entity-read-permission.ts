// The read permission behind each visibility preflight entity type.
//
// The satellite REST routes that read these entities enforce a catalog read
// id with requireCan (bin-api GET /assets/:id enforces bin.asset.get, and so
// on), so the org's role defaults and per-account overrides decide who reads
// them. The visibility preflight (can_access, entity links, attachment
// metadata) must give the same answer, or an agent would cite an entity to
// an asker whose role is refused it over REST. This module holds that
// mapping and asks the same resolver the satellites ask (the one behind
// POST /internal/permissions/dual-read), scoped to the entity's org.
//
// Entity types not listed here keep their per-type preflight rule only.

import { resolve } from '@bigbluebam/permissions';
import { env } from '../env.js';
import { loadPermissionContextForUser } from './permissions.service.js';

/**
 * entity_type -> the read id its satellite GET route enforces. Keep in step
 * with the routes named beside each entry.
 */
export const ENTITY_READ_PERMISSION: Readonly<Record<string, string>> = Object.freeze({
  // apps/bin-api/src/routes/assets.routes.ts GET /assets/:id
  'bin.asset': 'bin.asset.get',
  // apps/bin-api/src/routes/folders.routes.ts GET /folders/:id
  'bin.folder': 'bin.folder.get',
  // apps/bearing-api/src/routes/goals.ts GET /goals/:id
  'bearing.goal': 'bearing.goal.get',
  // apps/bearing-api/src/routes/key-results.ts GET /key-results/:id
  'bearing.kr': 'bearing.key_result.get',
  // apps/bolt-api/src/routes/automation.routes.ts GET /automations/:id
  'bolt.rule': 'bolt.automation.get',
  // apps/blip-api/src/routes/apps.routes.ts GET /apps/:id
  'blip.tracked_app': 'blip.app.read',
  // apps/blip-api/src/routes/views.routes.ts GET /apps/:id/types/:t/views
  'blip.saved_view': 'blip.view.read',
});

/**
 * Whether `userId` holds the read permission for `entityType` in `orgId`.
 * True for an entity type with no mapped read id, and whenever permission
 * enforcement is not 'on' (the satellites do not block in 'off' or 'warn'
 * either, so the two answers stay the same in every mode).
 */
export async function askerHoldsEntityReadPermission(
  userId: string,
  entityType: string,
  orgId: string,
): Promise<boolean> {
  const permissionId = ENTITY_READ_PERMISSION[entityType];
  if (!permissionId) return true;
  if (env.BBB_PERMISSIONS_ENFORCE !== 'on') return true;
  const scope = { org_id: orgId, project_id: null };
  const ctx = await loadPermissionContextForUser(userId, scope);
  if (!ctx) return false;
  return resolve(ctx, permissionId, scope).decision === 'allow';
}
