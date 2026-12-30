// Bond's "own only" visibility rule, in one place.
//
// Org owners and admins (and platform SuperUsers) see every deal and
// contact in the org. Every other role (member, viewer, guest, or a role
// string this service does not know) sees only the deals and contacts it
// owns. The rule is an allow-list of the privileged roles, so a new or
// lower role is restricted by default.
//
// Every read that returns deals or contacts passes the result of
// ownOnlyOwnerId() to its service as the owner filter: deal and contact
// list, detail, search and export, contact duplicates, deal stage history,
// related records, contacts and activities, and a company's contacts and
// deals. Aggregate analytics are not filtered by owner.

import { isOrgAdminOrOwner, type OrgRoleSubject } from '@bigbluebam/permissions';

/** The owner id to filter deals and contacts by, or undefined to see all. */
export function ownOnlyOwnerId(user: OrgRoleSubject & { id: string }): string | undefined {
  return isOrgAdminOrOwner(user) ? undefined : user.id;
}
