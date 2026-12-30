/**
 * Role checks the Bolt SPA uses to decide what to show. They mirror
 * bolt-api's lib/automation-access.ts (which enforces them): members,
 * admins, owners and SuperUsers author automations and see run history;
 * viewers and guests do neither.
 */

const AUTHOR_ROLES: ReadonlySet<string> = new Set(['member', 'admin', 'owner']);

export interface RoleUser {
  role: string;
  is_superuser?: boolean;
}

/** Whether the user may create, duplicate or change automations and see run history. */
export function canAuthorAutomations(user: RoleUser | null | undefined): boolean {
  if (!user) return false;
  return user.is_superuser === true || AUTHOR_ROLES.has(user.role);
}

/** A readable message for a failed run-history request. */
export function runHistoryErrorMessage(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  const message = (error as { message?: unknown } | null)?.message;
  if (status === 403) {
    return typeof message === 'string' && message.length > 0
      ? message
      : 'You do not have access to this run history.';
  }
  return typeof message === 'string' && message.length > 0 ? message : 'Unexpected error';
}
