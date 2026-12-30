import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasOrgRole, requireOrgRole } from '@bigbluebam/permissions';
import { requireAuth, requireScope } from '../plugins/auth.js';
import * as reviewLinkService from '../services/review-link.service.js';
import { NotFoundError, ConflictError } from '../services/errors.js';
import { hasApiKeyScope } from '../lib/api-key-scope.js';
import { checkPermission } from '../lib/read-permission.js';

const REVIEW_LINK_CREATE_PERMISSION = 'bay.review_link.create';

const createLinkSchema = z.object({
  asset_id: z.string().uuid(),
  expires_in_days: z.number().int().positive().max(365).nullable().optional(),
  allow_comments: z.boolean().optional(),
});

function sendError(reply: FastifyReply, request: FastifyRequest, err: unknown) {
  if (err instanceof NotFoundError) {
    return reply.status(404).send({
      error: { code: 'NOT_FOUND', message: err.message, details: [], request_id: request.id },
    });
  }
  if (err instanceof ConflictError) {
    return reply.status(409).send({
      error: { code: 'CONFLICT', message: err.message, details: [], request_id: request.id },
    });
  }
  throw err;
}

/**
 * True when the caller passes every gate on POST /review-links: an org
 * member or higher, an API key (if any) with read_write scope, and the
 * create permission (asked of the resolver as requireCan does, so it
 * decides when BBB_PERMISSIONS_ENFORCE is 'on').
 */
async function mayMintReviewLinks(request: FastifyRequest): Promise<boolean> {
  const user = request.user;
  if (!user) return false;
  if (!hasOrgRole(user, 'member')) return false;
  if (!hasApiKeyScope(user.api_key_scope, 'read_write')) return false;
  try {
    const result = await checkPermission(user, REVIEW_LINK_CREATE_PERMISSION, {
      method: 'POST',
      path: '/review-links',
    });
    return result === 'allow';
  } catch {
    return false;
  }
}

export default async function reviewLinkRoutes(fastify: FastifyInstance) {
  // POST /review-links — mint a public share link for a review
  fastify.post(
    '/review-links',
    { preHandler: [requireAuth, requireOrgRole('member'), requireScope('read_write'), fastify.requireCan('bay.review_link.create')] },
    async (request, reply) => {
      const body = createLinkSchema.parse(request.body);
      try {
        const link = await reviewLinkService.createReviewLink(
          request.user!.org_id,
          request.user!.id,
          body,
          request.user!.role,
        );
        return reply.status(201).send({ data: link });
      } catch (err) {
        return sendError(reply, request, err);
      }
    },
  );

  // GET /review-links?asset_id=... — list a review's share links
  fastify.get<{ Querystring: { asset_id?: string } }>(
    '/review-links',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('bay.review_link.list')] },
    async (request, reply) => {
      const assetId = (request.query as { asset_id?: string }).asset_id;
      if (!assetId) {
        return reply.status(400).send({
          error: { code: 'BAD_REQUEST', message: 'asset_id is required', details: [], request_id: request.id },
        });
      }
      // Only a caller who could mint a link gets working tokens: the same
      // org role, API key scope and permission as POST /review-links.
      const links = await reviewLinkService.listReviewLinks(request.user!.org_id, assetId, {
        canManage: await mayMintReviewLinks(request),
      });
      return reply.send({ data: links });
    },
  );

  // DELETE /review-links/:id — revoke (soft-disable) a share link. Kept as a
  // soft revoke (sets revoked_at) so view stats/audit survive.
  fastify.delete<{ Params: { id: string } }>(
    '/review-links/:id',
    { preHandler: [requireAuth, requireOrgRole('member'), requireScope('read_write'), fastify.requireCan('bay.review_link.delete')] },
    async (request, reply) => {
      try {
        const link = await reviewLinkService.revokeReviewLink(request.params.id, request.user!.org_id);
        return reply.send({ data: link });
      } catch (err) {
        return sendError(reply, request, err);
      }
    },
  );
}
