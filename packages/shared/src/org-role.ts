/**
 * The org role an organization membership carries, as every service reads
 * it from account_group_memberships (scope_type 'org', scope_id = the org)
 * joined to permission_groups.legacy_role:
 *   - a built-in group: its legacy role (owner, admin, member, viewer,
 *     guest);
 *   - a custom group (a group row whose permission group has no built-in
 *     role): 'member', and the group's own grants decide the rest;
 *   - no org-scope group row at all: 'guest'. Every supported write path
 *     creates the row with the membership, so a membership without one was
 *     made some other way, and it gets the least access instead of the
 *     member defaults.
 */
export function membershipOrgRole(hasGroupRow: boolean, legacyRole: string | null | undefined): string {
  if (typeof legacyRole === 'string' && legacyRole.length > 0) return legacyRole;
  return hasGroupRow ? 'member' : 'guest';
}
