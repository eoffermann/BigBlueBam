import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import {
  apiKeyAllowsProject,
  createProjectSchema,
  updateProjectSchema,
  addProjectMemberSchema,
} from '@bigbluebam/shared';
import * as projectService from '../services/project.service.js';
import * as orgService from '../services/org.service.js';
import {
  checkOrgPermission,
  isOrgPrivileged,
  orgRoleMayCreateProjects,
} from '../services/org-permissions.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { shadowOnly } from '../middleware/dual-read.js';
import { requireProjectAccess, requireProjectAdmin } from '../middleware/authorize.js';
import { cacheGetOrSet, cacheInvalidate, CACHE_KEYS } from '../lib/cache.js';

const USER_PROJECTS_TTL_SECONDS = 30;

/**
 * Drop every `bbb:user:<userId>:projects` key for a given project's members.
 * Called after any write that could change a user's visible project list
 * (create, update, archive, add-member). Best-effort — never throws.
 */
async function invalidateProjectListsForProject(redis: Redis, projectId: string): Promise<void> {
  const info = await projectService.getProjectOrgAndMemberIds(projectId);
  if (!info) return;
  await Promise.all(
    info.user_ids.map((uid) =>
      cacheInvalidate(redis, `${CACHE_KEYS.userProjects(uid)}:org:${info.org_id}`),
    ),
  );
}

function userProjectsKey(userId: string, orgId: string): string {
  return `${CACHE_KEYS.userProjects(userId)}:org:${orgId}`;
}

export default async function projectRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/projects',
    {
      preHandler: [requireAuth, shadowOnly('bam.project.list')],
      // A project-restricted key sees only its own projects (filtered
      // below); MCP resolves project names through this list.
      config: { projectRestrictedKeyAllowed: true },
    },
    async (request, reply) => {
      const keyProjectIds = request.user!.api_key_project_ids;
      const onlyKeyProjects = <T extends { id: string }>(rows: T[]): T[] =>
        rows.filter((p) => apiKeyAllowsProject(keyProjectIds, p.id));

      // SuperUsers see every project in the org; skip caching for them so
      // they don't share a key space with regular members whose views may
      // legitimately differ.
      if (request.user!.is_superuser) {
        const projects = await projectService.listProjects(
          request.user!.org_id,
          request.user!.id,
          true,
        );
        return reply.send({ data: onlyKeyProjects(projects) });
      }

      const projects = await cacheGetOrSet(
        fastify.redis,
        userProjectsKey(request.user!.id, request.user!.org_id),
        USER_PROJECTS_TTL_SECONDS,
        () => projectService.listProjects(request.user!.org_id, request.user!.id, false),
      );

      return reply.send({ data: onlyKeyProjects(projects) });
    },
  );

  fastify.post(
    '/projects',
    {
      preHandler: [
        requireAuth,
        fastify.requireCan('bam.project.create'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
    // The creator becomes the new project's admin, so the read-only viewer
    // role and the guest role never create projects, whatever the org's
    // members_can_create_projects setting says.
    if (!request.user!.is_superuser && !orgRoleMayCreateProjects(request.user!.role)) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: 'Your role in this organization does not allow creating projects',
          details: [],
          request_id: request.id,
        },
      });
    }

    // Enforce org-level permission: members_can_create_projects
    if (!request.user!.is_superuser && !isOrgPrivileged(request.user!.role)) {
      const org = await orgService.getOrganizationCached(fastify.redis, request.user!.org_id);
      if (!checkOrgPermission(org?.settings as Record<string, unknown> | null, 'members_can_create_projects')) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Your organization does not allow members to create projects',
            details: [],
            request_id: request.id,
          },
        });
      }
    }

    const data = createProjectSchema.parse(request.body);
    const project = await projectService.createProject(
      request.user!.org_id,
      data,
      request.user!.id,
    );
    // Creator's project list just gained a row — drop their cached copy.
    await cacheInvalidate(
      fastify.redis,
      userProjectsKey(request.user!.id, request.user!.org_id),
    );

    return reply.status(201).send({ data: project });
  });

  fastify.get<{ Params: { id: string } }>(
    '/projects/:id',
    { preHandler: [requireAuth, requireProjectAccess(), shadowOnly('bam.project.get')] },
    async (request, reply) => {
      const project = await projectService.getProject(request.params.id);
      if (!project) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Project not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: project });
    },
  );

  fastify.patch<{ Params: { id: string } }>(
    '/projects/:id',
    {
      preHandler: [
        requireAuth,
        requireProjectAdmin(),
        fastify.requireCan('bam.project.update'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const data = updateProjectSchema.parse(request.body);
      const project = await projectService.updateProject(request.params.id, data);
      await invalidateProjectListsForProject(fastify.redis, request.params.id);

      if (!project) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Project not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: project });
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    '/projects/:id',
    {
      preHandler: [
        requireAuth,
        requireProjectAdmin(),
        // Wave B dual-read sample (destructive verb, project scope).
        fastify.requireCan('bam.project.delete'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      if (!request.user!.is_superuser) {
        // Enforce org-level permission: members_can_delete_own_projects.
        // If the user is not an org admin/owner, they may only delete projects
        // they created, and only if the org permission allows it.
        if (!isOrgPrivileged(request.user!.role)) {
          const existingProject = await projectService.getProject(request.params.id);
          const org = await orgService.getOrganizationCached(fastify.redis, request.user!.org_id);
          const permitted = checkOrgPermission(
            org?.settings as Record<string, unknown> | null,
            'members_can_delete_own_projects',
          );
          const isCreator =
            existingProject !== null &&
            (existingProject as { created_by?: string | null }).created_by === request.user!.id;
          if (!permitted || !isCreator) {
            return reply.status(403).send({
              error: {
                code: 'FORBIDDEN',
                message: 'Your organization does not allow members to delete this project',
                details: [],
                request_id: request.id,
              },
            });
          }
        }
      }

      const project = await projectService.archiveProject(request.params.id);
      await invalidateProjectListsForProject(fastify.redis, request.params.id);
      if (!project) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Project not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: project });
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/projects/:id/members',
    { preHandler: [requireAuth, requireProjectAccess(), shadowOnly('bam.project_member.get')] },
    async (request, reply) => {
      const members = await projectService.getProjectMembers(request.params.id);
      return reply.send({ data: members });
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/projects/:id/members',
    {
      preHandler: [
        requireAuth,
        requireProjectAdmin(),
        requireScope('read_write'),
        fastify.requireCan('bam.project_member.create'),
      ],
    },
    async (request, reply) => {
      const data = addProjectMemberSchema.parse(request.body);

      // Only people who belong to the project's org can join it.
      const info = await projectService.getProjectOrgAndMemberIds(request.params.id);
      if (!info) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Project not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      if (!(await orgService.isOrgMember(info.org_id, data.user_id))) {
        return reply.status(400).send({
          error: {
            code: 'NOT_ORG_MEMBER',
            message: 'That user is not a member of this organization',
            details: [{ field: 'user_id', issue: 'not_org_member' }],
            request_id: request.id,
          },
        });
      }

      const newMembership = await projectService.addProjectMember(
        request.params.id,
        data.user_id,
        data.role,
        request.user!.id,
      );
      await invalidateProjectListsForProject(fastify.redis, request.params.id);

      return reply.status(201).send({ data: newMembership });
    },
  );
}
