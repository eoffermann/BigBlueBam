import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requireScope } from '../plugins/auth.js';
import * as policyService from '../services/policy.service.js';
import { requireOrgRole } from '@bigbluebam/permissions';

const setPolicySchema = z.object({
  scope: z.enum(['System', 'Organization', 'Project']),
  organization_id: z.string().uuid().optional(),
  project_id: z.string().uuid().optional(),
  min_expiry_days: z.number().int().min(1),
  max_expiry_days: z.number().int().min(1),
  default_expiry_days: z.number().int().min(1),
  grace_period_days: z.number().int().min(1),
});

const resolveQuerySchema = z.object({
  project_id: z.string().uuid().optional(),
});

export default async function policyRoutes(fastify: FastifyInstance) {
  // GET /policies — returns the effective policy for the requester's scope
  fastify.get(
    '/policies',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('beacon.policy.list')] },
    async (request, reply) => {
      const query = resolveQuerySchema.parse(request.query);
      const policy = await policyService.resolveExpiryPolicy(
        query.project_id ?? null,
        request.user!.org_id,
      );
      return reply.send({ data: policy });
    },
  );

  // PUT /policies: set or update a policy. Organization scope needs an org
  // admin or owner, Project scope an org admin or owner or that project's
  // admin (checked in the handler), and System scope a SuperUser. Viewers
  // and guests never reach the handler.
  fastify.put(
    '/policies',
    {
      preHandler: [
        requireAuth,
        requireOrgRole('member'),
        fastify.requireCan('beacon.policy.update'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const data = setPolicySchema.parse(request.body);

      const forbidden = (message: string) =>
        reply.status(403).send({
          error: { code: 'FORBIDDEN', message, details: [], request_id: request.id },
        });

      // Permission checks per §8. These hold whether or not the permission
      // catalog check above is enforcing.
      const user = request.user!;
      const isOrgAdmin = user.is_superuser || user.role === 'admin' || user.role === 'owner';

      if (data.scope === 'System' && !user.is_superuser) {
        return forbidden('Only SuperUsers can set system-level policies');
      }
      if (data.scope === 'Organization' && !isOrgAdmin) {
        return forbidden('Only org admins and owners can set organization-level policies');
      }
      if (data.scope === 'Project') {
        if (!data.project_id) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'project_id is required for Project policies',
              details: [{ field: 'project_id', issue: 'required' }],
              request_id: request.id,
            },
          });
        }
        // The project must be in the caller's org (404 otherwise), and the
        // caller must be an org admin/owner or an admin of that project.
        await policyService.assertProjectInOrg(data.project_id, user.org_id);
        if (!isOrgAdmin && !(await policyService.isProjectAdmin(data.project_id, user.id))) {
          return forbidden('Only org admins, owners and project admins can set project-level policies');
        }
      }

      const result = await policyService.setPolicy(
        data.scope,
        request.user!.org_id, // always use session org — ignore client-supplied org_id
        data.project_id,
        {
          min_expiry_days: data.min_expiry_days,
          max_expiry_days: data.max_expiry_days,
          default_expiry_days: data.default_expiry_days,
          grace_period_days: data.grace_period_days,
        },
        request.user!.id,
      );

      return reply.send({ data: result.policy, warnings: result.warnings });
    },
  );

  // GET /policies/resolve — preview resolved policy for a project
  fastify.get(
    '/policies/resolve',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('beacon.policy_resolve.list')] },
    async (request, reply) => {
      const query = resolveQuerySchema.parse(request.query);
      const policy = await policyService.resolveExpiryPolicy(
        query.project_id ?? null,
        request.user!.org_id,
      );
      return reply.send({ data: policy });
    },
  );
}
