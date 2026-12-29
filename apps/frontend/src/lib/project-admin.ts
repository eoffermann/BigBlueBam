/**
 * Project settings and integrations (Slack, GitHub, outbound webhooks) are
 * changed only by project admins; the API answers 403 for other members.
 * GET /projects returns each project with the caller's `membership_role`
 * (SuperUsers see 'owner' and pass the API check), so the UI can hide or
 * disable write controls up front instead of failing on Save.
 */
export function canManageProject(
  user: { is_superuser?: boolean | null } | null | undefined,
  project: { membership_role?: string | null } | null | undefined,
): boolean {
  if (user?.is_superuser === true) return true;
  return project?.membership_role === 'admin';
}

/** Message shown when a project settings write fails. */
export function projectWriteErrorMessage(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 403) return 'Only project admins can change this setting.';
  const message = err instanceof Error ? err.message : '';
  return message ? `Could not save: ${message}` : 'Could not save. Try again.';
}
