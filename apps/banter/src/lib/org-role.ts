/**
 * Org owners, org admins and SuperUsers. banter-api checks this role rule
 * directly on the org settings and Slack import routes (they hold the
 * LiveKit secret and the speech/LLM provider keys), on top of the
 * permission check, so a permission granted through a custom group alone
 * does not open them. Screens that call those routes gate on the same rule
 * so nobody is shown controls the API will refuse.
 */
export function isOrgAdminOrOwner(
  user: { role?: string | null; is_superuser?: boolean | null } | null | undefined,
): boolean {
  if (!user) return false;
  return user.is_superuser === true || user.role === 'owner' || user.role === 'admin';
}
