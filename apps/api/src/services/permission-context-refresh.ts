// Best-effort drop of a user's cached PermissionContext after a change
// that feeds it (for example a project admin role, which the context
// loader turns into a project-scope Admin membership). Never throws: if
// the cache cannot be reached, the 5-minute context TTL still applies.

export async function refreshPermissionContext(
  userId: string,
  orgId: string | null | undefined,
): Promise<void> {
  try {
    const mod = await import('./permissions.service.js');
    await mod.invalidatePermissionsForUser(userId, orgId ?? undefined);
  } catch {
    // Cache unavailable; the TTL covers it.
  }
}
