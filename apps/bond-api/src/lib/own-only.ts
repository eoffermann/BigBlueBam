// Bond's "own only" visibility rule, in one place.
//
// Org owners and admins (and platform SuperUsers) see every deal and
// contact in the org. Every other role (member, viewer, guest, or a role
// string this service does not know) sees only the deals and contacts it
// owns. The rule is an allow-list of the privileged roles, so a new or
// lower role is restricted by default.
//
// Reads: every read that returns deals or contacts passes the result of
// ownOnlyOwnerId() to its service as the owner filter: deal and contact
// list, detail, search and export, contact duplicates, deal stage history,
// related records, contacts and activities, a company's contacts and
// deals (its own routes and the ones embedded in company detail), the
// deals embedded in contact detail, the activity list and detail, and the
// stale-deal list, and the loss reasons and competitor names in the
// win/loss report. The other analytics are aggregates (counts and sums by
// stage) and are not filtered by owner. The pipeline WebSocket
// (routes/ws.routes.ts) tells a restricted role only that a deal on the
// pipeline changed, without the deal id, stage or outcome.
//
// Writes: a restricted role changes only the deals and contacts it owns
// (update, delete, restore, merge, stage moves, win or loss, duplicate,
// deal contacts, activities, lead-score recalculation), and only org owners and admins move a
// record to another owner. A record the caller may not see is "not
// found", the same answer the read gives.

import { isOrgAdminOrOwner, type OrgRoleSubject } from '@bigbluebam/permissions';
import { BondError } from './utils.js';

/** The owner id to filter deals and contacts by, or undefined to see all. */
export function ownOnlyOwnerId(user: OrgRoleSubject & { id: string }): string | undefined {
  return isOrgAdminOrOwner(user) ? undefined : user.id;
}

/**
 * Refuse an owner_id the caller may not set. Org owners and admins may give
 * a deal or contact to anyone in the org; every other role may only keep
 * it (or create it) as its own. `ownerId` undefined means "not changing".
 */
export function assertMayAssignOwner(
  user: OrgRoleSubject & { id: string },
  ownerId: string | null | undefined,
): void {
  if (ownerId === undefined) return;
  if (ownOnlyOwnerId(user) === undefined) return;
  if (ownerId === user.id) return;
  throw new BondError(403, 'FORBIDDEN', 'Only org admins and owners can assign a record to another owner');
}
