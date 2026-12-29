// Pure helpers for the api's permission resolver wiring. No database or
// Fastify imports, so they are cheap to unit test.

import type { PermissionScope } from '@bigbluebam/permissions';

/** Built-in group ids seeded by migration 0146. */
export const BUILTIN_ADMIN_GROUP_ID = '22222222-2222-4222-8222-222222222222';
export const BUILTIN_MEMBER_GROUP_ID = '33333333-3333-4333-8333-333333333333';

/**
 * Group id used only inside a loaded PermissionContext for project admin
 * roles. It is never stored; its defaults are derived from the built-in
 * Admin group by projectAdminDefaults().
 */
export const PROJECT_ADMIN_GROUP_ID = 'builtin:project-admin';

/** Routes whose `:id` param is a Bam project id: /projects/:id and below. */
const PROJECT_ID_ROUTE = /^\/projects\/:id(?:\/|$)/;

/**
 * Work out the permission scope for a request.
 *
 *   - `:projectId`, `:project_id` or `:projId` params name the project.
 *   - On /projects/:id and its sub-routes, `:id` is the project.
 *   - A project id that an earlier preHandler resolved from an entity
 *     (requireProjectAccessForEntity sets request.resolvedProjectId) is
 *     used when nothing else names the project. This only applies when
 *     that preHandler runs BEFORE requireCan. Most entity routes (for
 *     example /labels/:id, /epics/:id, /comments/:id) list requireCan
 *     first, so their scope has no project and project-admin grants do
 *     not reach them; they resolve from the org-level defaults. Today
 *     that makes no difference, because the only project-admin id where
 *     Admin and Member differ is bam.project.delete on /projects/:id.
 *     Reorder the preHandlers on a route that needs project scope.
 */
export function scopeFromRequestParts(parts: {
  orgId: string | null | undefined;
  routeUrl: string | null | undefined;
  params: Record<string, string | undefined> | null | undefined;
  resolvedProjectId?: string | null;
}): PermissionScope {
  const params = parts.params ?? {};
  let projectId = params.projectId ?? params.project_id ?? params.projId ?? null;
  if (!projectId && parts.routeUrl && PROJECT_ID_ROUTE.test(parts.routeUrl)) {
    projectId = params.id ?? null;
  }
  if (!projectId && parts.resolvedProjectId) projectId = parts.resolvedProjectId;
  return { org_id: parts.orgId ?? null, project_id: projectId };
}

/**
 * Bam permissions a project admin holds inside their project: the
 * project itself and its structure (members, phases, labels, epics,
 * custom fields, views, sprints, templates, states), project webhooks,
 * integrations, imports and calling settings.
 */
const PROJECT_ADMIN_RESOURCE =
  /^(?:project(?:_[a-z0-9_]+)?|phase|label|epic|custom_field|view|webhook|sprint(?:_[a-z0-9_]+)?|task_template(?:_[a-z0-9_]+)?|task_state)$/;

export function isProjectAdminPermission(permissionId: string): boolean {
  const [app, resource] = permissionId.split('.');
  return app === 'bam' && resource !== undefined && PROJECT_ADMIN_RESOURCE.test(resource);
}

interface MembershipLike {
  group_id: string;
  scope_type: string;
  scope_id: string | null;
  detached_at: unknown;
}

/**
 * True when the caller's live org-scope group is the built-in Member
 * group, the only case where project admin roles add anything (Owner and
 * Admin already hold every project-admin permission; Viewer and Guest
 * stay read-only whatever their project role).
 */
export function isLiveOrgMember(memberships: readonly MembershipLike[], orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  const orgRow = memberships.find((m) => m.scope_type === 'org' && m.scope_id === orgId);
  return Boolean(orgRow && orgRow.detached_at == null && orgRow.group_id === BUILTIN_MEMBER_GROUP_ID);
}

/**
 * Project-scope memberships for the projects a Member administers
 * (project_memberships.role = 'admin'). Each one places the user in the
 * project-admin group at that project's scope. That group only has
 * defaults for project-admin permissions (see projectAdminDefaults), so
 * every other permission falls through to the user's org Member defaults.
 * A project that already has an explicit project-scope membership keeps it.
 *
 * A user with any org-scope per-account deny is left alone: the project
 * scope resolves before the org scope, so an added project membership
 * would step over that deny inside the project.
 */
export function projectAdminMemberships(
  memberships: readonly MembershipLike[],
  orgId: string | null | undefined,
  adminProjectIds: readonly string[],
  overrides: readonly { scope_type: string; scope_id: string | null; granted: boolean }[] = [],
): { group_id: string; scope_type: 'project'; scope_id: string; detached_at: null }[] {
  if (!isLiveOrgMember(memberships, orgId)) return [];
  if (overrides.some((o) => o.scope_type === 'org' && o.scope_id === orgId && !o.granted)) return [];
  const existing = new Set(memberships.filter((m) => m.scope_type === 'project').map((m) => m.scope_id));
  return [...new Set(adminProjectIds)]
    .filter((id) => !existing.has(id))
    .map((id) => ({ group_id: PROJECT_ADMIN_GROUP_ID, scope_type: 'project' as const, scope_id: id, detached_at: null }));
}

/**
 * Defaults for the project-admin group: the built-in Admin group's
 * decision for every project-admin permission, keyed the way the
 * resolver reads group_defaults.
 */
export function projectAdminDefaults(
  defaultRows: readonly { group_id: string; permission_id: string; granted: boolean }[],
): [string, boolean][] {
  return defaultRows
    .filter((d) => d.group_id === BUILTIN_ADMIN_GROUP_ID && isProjectAdminPermission(d.permission_id))
    .map((d) => [`${PROJECT_ADMIN_GROUP_ID}:${d.permission_id}`, d.granted]);
}
