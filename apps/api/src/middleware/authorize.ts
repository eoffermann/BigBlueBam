import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { projects } from '../db/schema/projects.js';
import { tasks } from '../db/schema/tasks.js';
import { sprints } from '../db/schema/sprints.js';
import { phases } from '../db/schema/phases.js';
import { labels } from '../db/schema/labels.js';
import { epics } from '../db/schema/epics.js';
import { customFieldDefinitions } from '../db/schema/custom-fields.js';
import { taskTemplates } from '../db/schema/task-templates.js';
import { webhooks } from '../db/schema/webhooks.js';
import { comments } from '../db/schema/comments.js';
import { attachments } from '../db/schema/attachments.js';
import { savedViews } from '../db/schema/saved-views.js';
import { commentReactions } from '../db/schema/comment-reactions.js';
import { isOrgPrivileged } from '../services/org-permissions.js';
import { apiKeyAllowsProject } from '@bigbluebam/shared';

type KeyRestrictedUser = { api_key_project_ids?: string[] | null; is_superuser?: boolean };

function isProjectRestricted(user: KeyRestrictedUser): boolean {
  return Array.isArray(user.api_key_project_ids) && user.api_key_project_ids.length > 0;
}

/** Record that a project guard checked this request's project (see enforceProjectRestrictedKey). */
function markProjectChecked(request: FastifyRequest): void {
  (request as { apiKeyProjectChecked?: boolean }).apiKeyProjectChecked = true;
}

// ── Entity → project_id resolution tables ──────────────────────────────

type EntityType =
  | 'task'
  | 'sprint'
  | 'phase'
  | 'label'
  | 'epic'
  | 'custom_field'
  | 'task_template'
  | 'webhook'
  | 'comment'
  | 'attachment'
  | 'saved_view'
  | 'comment_reaction';

/**
 * Given an entity type and its ID, resolve the project_id.
 * For comments and attachments, we first resolve the task_id, then the project_id.
 * For comment_reactions, we resolve comment -> task -> project.
 */
async function resolveProjectId(
  entityType: EntityType,
  entityId: string,
): Promise<string | null> {
  switch (entityType) {
    case 'task': {
      const [row] = await db.select({ project_id: tasks.project_id }).from(tasks).where(eq(tasks.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'sprint': {
      const [row] = await db.select({ project_id: sprints.project_id }).from(sprints).where(eq(sprints.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'phase': {
      const [row] = await db.select({ project_id: phases.project_id }).from(phases).where(eq(phases.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'label': {
      const [row] = await db.select({ project_id: labels.project_id }).from(labels).where(eq(labels.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'epic': {
      const [row] = await db.select({ project_id: epics.project_id }).from(epics).where(eq(epics.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'custom_field': {
      const [row] = await db.select({ project_id: customFieldDefinitions.project_id }).from(customFieldDefinitions).where(eq(customFieldDefinitions.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'task_template': {
      const [row] = await db.select({ project_id: taskTemplates.project_id }).from(taskTemplates).where(eq(taskTemplates.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'webhook': {
      const [row] = await db.select({ project_id: webhooks.project_id }).from(webhooks).where(eq(webhooks.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'comment': {
      const [row] = await db
        .select({ project_id: tasks.project_id })
        .from(comments)
        .innerJoin(tasks, eq(comments.task_id, tasks.id))
        .where(eq(comments.id, entityId))
        .limit(1);
      return row?.project_id ?? null;
    }
    case 'attachment': {
      const [row] = await db
        .select({ project_id: tasks.project_id })
        .from(attachments)
        .innerJoin(tasks, eq(attachments.task_id, tasks.id))
        .where(eq(attachments.id, entityId))
        .limit(1);
      return row?.project_id ?? null;
    }
    case 'saved_view': {
      const [row] = await db.select({ project_id: savedViews.project_id }).from(savedViews).where(eq(savedViews.id, entityId)).limit(1);
      return row?.project_id ?? null;
    }
    case 'comment_reaction': {
      const [row] = await db
        .select({ project_id: tasks.project_id })
        .from(commentReactions)
        .innerJoin(comments, eq(commentReactions.comment_id, comments.id))
        .innerJoin(tasks, eq(comments.task_id, tasks.id))
        .where(eq(commentReactions.id, entityId))
        .limit(1);
      return row?.project_id ?? null;
    }
    default:
      return null;
  }
}

// ── Project access levels ──────────────────────────────────────────────
//
// Project membership alone only lets a caller READ a project. Changing
// anything also depends on the caller's project role and org role:
//
//   read     any project member (viewer, member, admin), any org role.
//   comment  project member or admin; org role other than viewer. Guests,
//            who are invited to a project as members, may comment and react.
//   write    project member or admin; org role member, admin or owner.
//            Creating and changing tasks, comments, attachments, time
//            entries, and creating and editing labels, epics, custom fields
//            and task templates.
//   admin    project admin; org role member, admin or owner. Project
//            configuration: settings, members, integrations, imports,
//            phases and sprints (create, change, reorder, start, complete,
//            cancel), and deleting labels, epics, custom fields and task
//            templates. Routes pass this level explicitly
//            (requireProjectAdmin / requireProjectAdminForEntity); the
//            per-method default never reaches it.
//
// SuperUsers pass every level. The org viewer role is read-only everywhere
// and the org guest role may only comment, whatever their project role.

export type ProjectAccessLevel = 'read' | 'comment' | 'write' | 'admin';

/** Org roles that may only read project content. */
const READ_ONLY_ORG_ROLES: ReadonlySet<string> = new Set(['viewer']);
/** Org roles that may read and comment, but not change project content. */
const COMMENT_ONLY_ORG_ROLES: ReadonlySet<string> = new Set(['guest']);
/** Project roles that may change project content. */
const PROJECT_WRITE_ROLES: ReadonlySet<string> = new Set(['admin', 'member']);

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The level a guard requires when its route does not name one: `read` for
 * GET/HEAD/OPTIONS, `write` for every other method. Routes that take a
 * comment, or that read through a POST, pass their level explicitly.
 */
function levelForRequest(request: FastifyRequest, level: ProjectAccessLevel | undefined): ProjectAccessLevel {
  if (level) return level;
  return SAFE_METHODS.has(request.method.toUpperCase()) ? 'read' : 'write';
}

/**
 * The single rule deciding whether an org role plus a project role reach an
 * access level. `projectRole` is null when the caller holds no membership.
 * An unknown or missing org role never passes a level above `read`.
 */
export function projectRoleAllows(
  level: ProjectAccessLevel,
  orgRole: string | undefined | null,
  projectRole: string | null,
): boolean {
  if (projectRole === null) return false;
  if (level === 'read') return true;
  if (!orgRole || READ_ONLY_ORG_ROLES.has(orgRole)) return false;
  if (!PROJECT_WRITE_ROLES.has(projectRole)) return false;
  if (level === 'comment') return true;
  if (COMMENT_ONLY_ORG_ROLES.has(orgRole)) return false;
  if (level === 'write') return true;
  return projectRole === PROJECT_ADMIN_ROLE;
}

function insufficientProjectRole(request: FastifyRequest, reply: FastifyReply, level: ProjectAccessLevel) {
  return reply.status(403).send({
    error: {
      code: 'FORBIDDEN',
      message:
        level === 'admin'
          ? 'Project admin role required'
          : 'Your role in this project does not allow this change',
      details: [],
      request_id: request.id,
    },
  });
}

/**
 * Middleware factory that verifies the user has membership in the project
 * that owns the entity referenced by `:paramName` in the URL, and that their
 * roles reach `level` (default: `read` for GET, `write` otherwise; see
 * ProjectAccessLevel).
 *
 * Returns 404 (not 403) when the caller has no access at all, to prevent
 * enumeration, and 403 when a member's role is too low. SuperUsers always
 * pass (consistent with other middleware).
 *
 * Caches the resolved project_id on `request.resolvedProjectId` so
 * downstream handlers can use it without re-querying.
 */
export function requireProjectAccessForEntity(
  entityType: EntityType,
  paramName = 'id',
  level?: ProjectAccessLevel,
) {
  return buildEntityGuard(entityType, paramName, level);
}

/**
 * Same as requireProjectAccessForEntity, plus the caller must hold the
 * project admin role in the owning project (403 otherwise). SuperUsers pass.
 */
export function requireProjectAdminForEntity(
  entityType: EntityType,
  paramName = 'id',
) {
  return buildEntityGuard(entityType, paramName, 'admin');
}

function buildEntityGuard(entityType: EntityType, paramName: string, fixedLevel: ProjectAccessLevel | undefined) {
  return async function checkProjectAccessForEntity(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }

    // A project-restricted key is held to its projects even for a SuperUser.
    if (request.user.is_superuser && !isProjectRestricted(request.user)) return;

    const params = request.params as Record<string, string>;
    const entityId = params?.[paramName];

    if (!entityId) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: `Missing parameter: ${paramName}`,
          details: [],
          request_id: request.id,
        },
      });
    }

    const projectId = await resolveProjectId(entityType, entityId);

    if (!projectId) {
      // Entity does not exist — return 404
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Resource not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    if (request.user.is_superuser) {
      if (!apiKeyAllowsProject(request.user.api_key_project_ids, projectId)) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Resource not found', details: [], request_id: request.id },
        });
      }
      markProjectChecked(request);
      return;
    }

    // Same project access rule as requireProjectAccess (resolveProjectRole).
    const role = await resolveProjectRole(request.user, projectId);
    if (role === null) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Resource not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    const level = levelForRequest(request, fixedLevel);
    if (!projectRoleAllows(level, request.user.role, role)) {
      return insufficientProjectRole(request, reply, level);
    }

    // Cache for downstream use
    (request as any).resolvedProjectId = projectId;
    markProjectChecked(request);
  };
}

/**
 * Marker set on every project-access preHandler built by this module. The
 * route inventory test (test/project-route-access.test.ts) uses it to check
 * that every `/projects/:id` route carries one of these guards.
 */
export const PROJECT_ACCESS_GUARD = Symbol.for('bbb.projectAccessGuard');

/** Project role that may manage a project's settings and integrations. */
export const PROJECT_ADMIN_ROLE = 'admin';

type ProjectGuard = ((request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) & {
  [PROJECT_ACCESS_GUARD]?: true;
};

function markGuard<T extends ProjectGuard>(fn: T): T {
  fn[PROJECT_ACCESS_GUARD] = true;
  return fn;
}

function projectNotFound(request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send({
    error: {
      code: 'NOT_FOUND',
      message: 'Project not found',
      details: [],
      request_id: request.id,
    },
  });
}

/**
 * The single project access rule: the project exists, belongs to the
 * caller's active org, and the caller holds a project_memberships row.
 * Returns the caller's project role, or null when the caller has no access.
 * SuperUsers are handled by the callers (they skip the check).
 */
export async function resolveProjectRole(
  user: { id: string; org_id: string } & KeyRestrictedUser,
  projectId: string,
): Promise<string | null> {
  // A project-restricted API key reaches only its own projects.
  if (!apiKeyAllowsProject(user.api_key_project_ids, projectId)) return null;

  const [project] = await db
    .select({ org_id: projects.org_id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project || project.org_id !== user.org_id) return null;

  const [membership] = await db
    .select({ user_id: projectMemberships.user_id, role: projectMemberships.role })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.project_id, projectId),
        eq(projectMemberships.user_id, user.id),
      ),
    )
    .limit(1);

  if (!membership) return null;
  return membership.role ?? 'member';
}

/**
 * Boolean form of the project access rule for code that is not a route
 * preHandler (websocket room joins, routes that learn the project id from a
 * body or a looked-up row). `level` defaults to `read`; routes that change
 * project content must pass `write` (see ProjectAccessLevel). SuperUsers pass.
 */
export async function canAccessProject(
  user: { id: string; org_id: string; is_superuser?: boolean; role?: string } & KeyRestrictedUser,
  projectId: string,
  level: ProjectAccessLevel = 'read',
): Promise<boolean> {
  if (!apiKeyAllowsProject(user.api_key_project_ids, projectId)) return false;
  if (user.is_superuser) return true;
  return projectRoleAllows(level, user.role, await resolveProjectRole(user, projectId));
}

function buildProjectGuard(paramName: string, fixedLevel: ProjectAccessLevel | undefined) {
  return markGuard(async function checkProjectAccess(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }

    // A project-restricted key is held to its projects even for a SuperUser.
    if (request.user.is_superuser && !isProjectRestricted(request.user)) return;

    const params = request.params as Record<string, string>;
    const projectId = params?.[paramName];

    if (!projectId) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: `Missing parameter: ${paramName}`,
          details: [],
          request_id: request.id,
        },
      });
    }

    if (request.user.is_superuser) {
      if (!apiKeyAllowsProject(request.user.api_key_project_ids, projectId)) {
        return projectNotFound(request, reply);
      }
      markProjectChecked(request);
      return;
    }

    const role = await resolveProjectRole(request.user, projectId);
    if (role === null) return projectNotFound(request, reply);

    const level = levelForRequest(request, fixedLevel);
    if (!projectRoleAllows(level, request.user.role, role)) {
      return insufficientProjectRole(request, reply, level);
    }
    markProjectChecked(request);
  });
}

/**
 * Middleware that verifies the user has membership in the project referenced
 * by `:paramName` (default `:id`), that the project belongs to the user's
 * org, and that the user's roles reach `level` (default: `read` for GET,
 * `write` for other methods; see ProjectAccessLevel).
 *
 * Use this for project-scoped routes like GET /projects/:id/tasks.
 * Returns 404 when the caller has no access (anti-enumeration) and 403 when
 * a member's role is too low for the change.
 */
export function requireProjectAccess(paramName = 'id', level?: ProjectAccessLevel) {
  return buildProjectGuard(paramName, level);
}

/**
 * Same access rule as requireProjectAccess, plus the caller must hold the
 * project admin role. Callers without access get 404; members without the
 * admin role get 403. SuperUsers pass.
 *
 * Use this for project settings and integrations (PATCH /projects/:id,
 * member management, Slack and GitHub integration config).
 */
export function requireProjectAdmin(paramName = 'id') {
  return buildProjectGuard(paramName, 'admin');
}

/**
 * Middleware for project administration routes such as a project's Slack
 * and GitHub integrations. The project referenced by `:paramName` must
 * belong to the caller's org (404 otherwise), and the caller must be an
 * org owner or admin, or hold the admin role in that project. A project
 * member without the admin role gets 403; anyone else gets 404.
 * SuperUsers bypass the check.
 *
 * Unlike requireProjectAdmin, an org owner or admin passes without a project
 * membership. Used for the Slack and GitHub integration routes.
 */
export function requireProjectOrOrgAdmin(paramName = 'id') {
  return markGuard(async function checkProjectAdmin(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }

    // A project-restricted key is held to its projects even for a SuperUser.
    if (request.user.is_superuser && !isProjectRestricted(request.user)) return;

    const params = request.params as Record<string, string>;
    const projectId = params?.[paramName];
    if (!projectId) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: `Missing parameter: ${paramName}`,
          details: [],
          request_id: request.id,
        },
      });
    }

    if (!apiKeyAllowsProject(request.user.api_key_project_ids, projectId)) {
      return projectNotFound(request, reply);
    }
    if (request.user.is_superuser) {
      markProjectChecked(request);
      return;
    }

    if (isOrgPrivileged(request.user.role)) {
      // Org owners and admins need no project membership, only a project
      // in their active org.
      const [project] = await db
        .select({ org_id: projects.org_id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project || project.org_id !== request.user.org_id) return projectNotFound(request, reply);
      markProjectChecked(request);
      return;
    }

    // Everyone else follows the single project access rule.
    const role = await resolveProjectRole(request.user, projectId);
    if (role === null) return projectNotFound(request, reply);
    if (!projectRoleAllows('admin', request.user.role, role)) {
      return insufficientProjectRole(request, reply, 'admin');
    }
    markProjectChecked(request);
  });
}

