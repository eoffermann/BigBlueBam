import { requireOrgRole } from '@bigbluebam/permissions';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { requireDocumentAccess, requireDocumentEditAccess } from '../middleware/authorize.js';
import { shadowOnly } from '../middleware/dual-read.js';
import { db } from '../db/index.js';
import { briefCollaborators } from '../db/schema/index.js';
import * as collaboratorService from '../services/collaborator.service.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guard for PATCH/DELETE /collaborators/:collabId.
 *
 * Changing or removing a grant needs edit rights on the grant's document,
 * the same as adding one (POST /documents/:id/collaborators): SuperUser,
 * org admin/owner, the creator, or an 'edit' collaborator. The collaborator
 * row is resolved first and its document id handed to
 * requireDocumentEditAccess(), as board-api's resolveCollabBoard does.
 *
 * With `allowSelf`, a collaborator may also remove their own grant (leaving
 * a document never widens anyone's access).
 */
function requireCollaboratorManageAccess(opts: { allowSelf: boolean }) {
  const editGuard = requireDocumentEditAccess();
  return async function checkCollaboratorManageAccess(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const { collabId } = request.params as { collabId: string };
    if (!collabId || !UUID_REGEX.test(collabId)) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Valid collaborator id is required',
          details: [],
          request_id: request.id,
        },
      });
    }

    const [collab] = await db
      .select({
        id: briefCollaborators.id,
        document_id: briefCollaborators.document_id,
        user_id: briefCollaborators.user_id,
      })
      .from(briefCollaborators)
      .where(eq(briefCollaborators.id, collabId))
      .limit(1);

    if (!collab) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Collaborator not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    // Removing your own grant needs no edit rights. The service still
    // checks the document is in the caller's org.
    if (opts.allowSelf && request.user && collab.user_id === request.user.id) return;

    // Hand the document id to the edit guard via params.id.
    (request.params as Record<string, string>).id = collab.document_id;
    return editGuard(request, reply);
  };
}

const addCollaboratorSchema = z.object({
  user_id: z.string().uuid(),
  permission: z.enum(['view', 'comment', 'edit']).default('view'),
});

const updateCollaboratorSchema = z.object({
  permission: z.enum(['view', 'comment', 'edit']),
});

export default async function collaboratorRoutes(fastify: FastifyInstance) {
  // GET /documents/:id/collaborators — List collaborators
  fastify.get<{ Params: { id: string } }>(
    '/documents/:id/collaborators',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('brief.document_collaborator.get'), requireDocumentAccess()] },
    async (request, reply) => {
      const doc = (request as any).document;
      const collaborators = await collaboratorService.listCollaborators(doc.id);
      return reply.send({ data: collaborators });
    },
  );

  // POST /documents/:id/collaborators — Add a collaborator
  fastify.post<{ Params: { id: string } }>(
    '/documents/:id/collaborators',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      preHandler: [requireAuth, requireDocumentEditAccess(), shadowOnly('brief.document_collaborator.create'), requireScope('read_write')],
    },
    async (request, reply) => {
      const data = addCollaboratorSchema.parse(request.body);
      const doc = (request as any).document;
      const collab = await collaboratorService.addCollaborator(doc.id, data, request.user!.org_id);
      return reply.status(201).send({ data: collab });
    },
  );

  // PATCH /collaborators/:collabId — Update collaborator permission
  fastify.patch<{ Params: { collabId: string } }>(
    '/collaborators/:collabId',
    {
      preHandler: [
        requireAuth,
        requireCollaboratorManageAccess({ allowSelf: false }),
        shadowOnly('brief.collaborator.update'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const data = updateCollaboratorSchema.parse(request.body);
      const collab = await collaboratorService.updateCollaborator(
        request.params.collabId,
        data,
        request.user!.org_id,
      );
      return reply.send({ data: collab });
    },
  );

  // DELETE /collaborators/:collabId — Remove a collaborator
  fastify.delete<{ Params: { collabId: string } }>(
    '/collaborators/:collabId',
    {
      preHandler: [
        requireAuth,
        requireCollaboratorManageAccess({ allowSelf: true }),
        shadowOnly('brief.collaborator.delete'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const deleted = await collaboratorService.removeCollaborator(
        request.params.collabId,
        request.user!.org_id,
      );
      if (!deleted) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Collaborator not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      return reply.send({ data: deleted });
    },
  );
}
