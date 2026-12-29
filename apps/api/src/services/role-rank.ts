/**
 * Org role ranking. The single place that orders org roles and decides
 * whether one member may act on another. Re-exported by org.service for
 * existing callers; user-deletion.service imports it directly (org.service
 * imports user-deletion.service, so the rule lives here to avoid a cycle).
 */
export const ROLE_HIERARCHY = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;

/**
 * Rank check: caller's level must be strictly ABOVE target's level, AND
 * caller must be at least admin. SuperUsers bypass the check entirely.
 */
export function checkRankAbove(
  callerRole: string,
  targetRole: string,
  callerIsSuperuser: boolean,
): { allowed: boolean; reason?: string } {
  if (callerIsSuperuser) return { allowed: true };

  const callerLevel = ROLE_HIERARCHY.indexOf(callerRole as (typeof ROLE_HIERARCHY)[number]);
  const targetLevel = ROLE_HIERARCHY.indexOf(targetRole as (typeof ROLE_HIERARCHY)[number]);

  if (callerLevel < 0 || targetLevel < 0) {
    return { allowed: false, reason: 'Unknown role' };
  }
  if (callerLevel < ROLE_HIERARCHY.indexOf('admin')) {
    return { allowed: false, reason: 'Caller must be admin or owner' };
  }
  if (callerLevel <= targetLevel) {
    return {
      allowed: false,
      reason: 'You cannot act on a user at or above your own role',
    };
  }
  return { allowed: true };
}

/**
 * True when the caller outranks the target (checkRankAbove) in every org of
 * `orgIds`. Roles come from org_id → role maps; a caller with no role in an
 * org counts as not outranking there, a target with no role row counts as
 * 'member' (the resolver default).
 */
export function outranksInEveryOrg(
  orgIds: Iterable<string>,
  callerRoles: Map<string, string>,
  targetRoles: Map<string, string>,
): boolean {
  for (const org of orgIds) {
    const callerRole = callerRoles.get(org);
    if (!callerRole) return false;
    if (!checkRankAbove(callerRole, targetRoles.get(org) ?? 'member', false).allowed) return false;
  }
  return true;
}
