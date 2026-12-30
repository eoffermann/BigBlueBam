import type { FastifyInstance } from 'fastify';
import { requireOrgRole } from '@bigbluebam/permissions';
import { requireAuth } from '../plugins/auth.js';
import * as svc from '../services/template.service.js';

export default async function templateRoutes(fastify: FastifyInstance) {
  // Reads take the org Viewer role or higher, like every Blueprint read.
  fastify.get('/templates', { preHandler: [requireAuth, requireOrgRole('viewer')] }, async (request, reply) => {
    const rows = await svc.listTemplates(request.user!.org_id);
    return reply.send({ data: rows });
  });
}
