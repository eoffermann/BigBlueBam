// Mirrors isOrgAdminOrOwner in @bigbluebam/permissions, which the API uses
// to gate org-wide settings such as periods. Used only to hide controls the
// API would refuse; the API is the authority.

export function isOrgAdminOrOwner(
  user: { role?: string | null; is_superuser?: boolean | null } | null | undefined,
): boolean {
  if (!user) return false;
  if (user.is_superuser === true) return true;
  return user.role === 'admin' || user.role === 'owner';
}
