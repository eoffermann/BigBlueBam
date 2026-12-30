// The read gate behind each can_access entity type.
//
// A satellite app's read routes enforce a catalog read id
// (requireCan('<app>.<resource>.get')), so the org's role defaults and
// per-account overrides decide whether a role reads the app at all. Some
// apps also put an org-viewer floor (requireOrgRole('viewer')) on the same
// routes, which refuses a guest in every enforcement mode. The can_access
// preflight (visibility.service.ts) answers "may this user read this
// entity", so after the entity's own visibility rule allows it, the asker
// must also pass the gate the entity's read route applies. Otherwise a guest
// would be told it may read an entity its REST route refuses, and the Banter
// Feed, agent posts, entity links, attachment metadata and task-link titles
// (task-links.service.ts) that trust the preflight would show it.
//
// This map is the one place that records, per entity type, which read id the
// route enforces and whether the route also holds the viewer floor. Add an
// entity type here when its app's read routes enforce their read id, and set
// `viewerFloor` exactly when those routes carry requireOrgRole('viewer').
// Entity types not listed here keep their per-type preflight rule only.

import { hasOrgRole, resolve as resolvePermission } from '@bigbluebam/permissions';
import { env } from '../env.js';
import { loadPermissionContextForUser } from './permissions.service.js';

export interface EntityReadGate {
  /** The catalog read id the entity's detail route enforces with requireCan. */
  permission: string;
  /** True when the same route also carries requireOrgRole('viewer'). */
  viewerFloor: boolean;
}

/** can_access entity type -> the gate its app's detail route enforces. */
export const ENTITY_READ_GATE: Readonly<Record<string, EntityReadGate>> = Object.freeze({
  // Read routes with requireOrgRole('viewer') and requireCan.
  'brief.document': { permission: 'brief.document.get', viewerFloor: true },
  'beacon.entry': { permission: 'beacon.beacon.get', viewerFloor: true },
  'board.board': { permission: 'board.board.get', viewerFloor: true },
  'bond.deal': { permission: 'bond.deal.get', viewerFloor: true },
  'bond.contact': { permission: 'bond.contact.get', viewerFloor: true },
  'bond.company': { permission: 'bond.company.get', viewerFloor: true },
  // apps/book-api/src/routes/events.routes.ts GET /events/:id
  'book.event': { permission: 'book.event.get', viewerFloor: true },
  // apps/bill-api/src/routes/invoices.routes.ts GET /invoices/:id
  'bill.invoice': { permission: 'bill.invoice.get', viewerFloor: true },
  // apps/blank-api/src/routes/forms.routes.ts GET /forms/:id
  'blank.form': { permission: 'blank.form.get', viewerFloor: true },
  // apps/bay-api/src/routes/assets.routes.ts GET /assets/:id
  'bay.asset': { permission: 'bay.asset.get', viewerFloor: true },
  // Read routes with requireCan alone.
  // apps/bin-api/src/routes/assets.routes.ts GET /assets/:id
  'bin.asset': { permission: 'bin.asset.get', viewerFloor: false },
  // apps/bin-api/src/routes/folders.routes.ts GET /folders/:id
  'bin.folder': { permission: 'bin.folder.get', viewerFloor: false },
  // apps/bearing-api/src/routes/goals.ts GET /goals/:id
  'bearing.goal': { permission: 'bearing.goal.get', viewerFloor: false },
  // apps/bearing-api/src/routes/key-results.ts GET /key-results/:id
  'bearing.kr': { permission: 'bearing.key_result.get', viewerFloor: false },
  // apps/bolt-api/src/routes/automation.routes.ts GET /automations/:id
  'bolt.rule': { permission: 'bolt.automation.get', viewerFloor: false },
  // apps/blip-api/src/routes/apps.routes.ts GET /apps/:id
  'blip.tracked_app': { permission: 'blip.app.read', viewerFloor: false },
  // apps/blip-api/src/routes/views.routes.ts GET /apps/:id/types/:t/views
  'blip.saved_view': { permission: 'blip.view.read', viewerFloor: false },
});

/**
 * Whether the asker passes `gate` in `orgId`, the way the satellite read
 * route does:
 *   - when the route holds the viewer floor, an org viewer or higher
 *     (`role`, the asker's role in orgId), in every enforcement mode; then
 *   - the role holds `gate.permission`, decided by the same resolver the
 *     satellites' requireCan asks. As with requireCan, only
 *     BBB_PERMISSIONS_ENFORCE=on refuses on this step.
 */
export async function askerPassesReadGate(
  userId: string,
  orgId: string,
  role: string | null | undefined,
  gate: EntityReadGate,
): Promise<boolean> {
  if (gate.viewerFloor && !hasOrgRole({ role }, 'viewer')) return false;
  if (env.BBB_PERMISSIONS_ENFORCE !== 'on') return true;
  const scope = { org_id: orgId, project_id: null };
  const ctx = await loadPermissionContextForUser(userId, scope);
  if (!ctx) return false;
  return resolvePermission(ctx, gate.permission, scope).decision === 'allow';
}
