import type { FastifyRequest, FastifyReply } from 'fastify';
import { isOrgPrivileged } from '../services/org-permissions.js';

/**
 * Fastify preHandler that allows only an admin or owner of the caller's
 * active org, or a SuperUser. Responds:
 *   - 401 UNAUTHORIZED if no authenticated user
 *   - 403 FORBIDDEN    for any other org role (member, viewer, guest)
 *
 * Place it next to requireCan(...) on org-admin routes. requireCan does not
 * deny while BBB_PERMISSIONS_ENFORCE is off, and requireScope('admin') only
 * limits API keys, so neither one is an org role check on its own. Must run
 * after requireAuth.
 */
export async function requireOrgAdmin(request: FastifyRequest, reply: FastifyReply) {
  const user = request.user;
  if (!user) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
  }
  if (user.is_superuser === true || isOrgPrivileged(user.role)) return;
  return reply.status(403).send({
    error: {
      code: 'FORBIDDEN',
      message: 'Only an organization admin or owner can do this',
      details: [],
      request_id: request.id,
    },
  });
}
