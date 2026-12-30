import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { briefDocuments } from '../db/schema/index.js';
import { computeDocumentAccess } from '../lib/document-access.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


declare module 'fastify' {
  interface FastifyRequest {
    document?: {
      id: string;
      org_id: string;
      project_id: string | null;
      folder_id: string | null;
      title: string;
      slug: string;
      status: string;
      visibility: string;
      created_by: string;
      updated_by: string | null;
      pinned: boolean;
      word_count: number;
      [key: string]: unknown;
    };
    /** The caller's rights on request.document (set by requireDocumentAccess). */
    documentAccess?: { canView: boolean; canEdit: boolean };
  }
}

/**
 * Document read-access guard.
 *
 * Loads a document by :id param (UUID or slug), checks org isolation,
 * visibility rules:
 *   - private: only owner or collaborator
 *   - project: project members (or owner/collaborator)
 *   - organization: all org members
 *
 * Attaches the document to `request.document` for downstream handlers.
 */
export function requireDocumentAccess() {
  return async function checkDocumentAccess(request: FastifyRequest, reply: FastifyReply) {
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

    const { id } = request.params as { id: string };
    if (!id) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Document id is required',
          details: [],
          request_id: request.id,
        },
      });
    }

    // Accept UUID or slug
    const isUuid = UUID_REGEX.test(id);
    const condition = isUuid
      ? eq(briefDocuments.id, id)
      : eq(briefDocuments.slug, id);

    const [doc] = await db
      .select()
      .from(briefDocuments)
      .where(condition)
      .limit(1);

    if (!doc) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Document not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    // Org isolation
    if (doc.org_id !== request.user.org_id && !request.user.is_superuser) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Document not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    (request as any).document = doc;

    // The shared rule (lib/document-access.ts), also used by the WebSocket.
    const access = await computeDocumentAccess(doc, request.user);
    if (access.canView) {
      request.documentAccess = { canView: access.canView, canEdit: access.canEdit };
      return;
    }

    // Not visible to this caller: 404 so the document's existence stays private.
    return reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Document not found',
        details: [],
        request_id: request.id,
      },
    });
  };
}

/**
 * Document edit-access guard.
 *
 * Extends read access to verify the user has edit permission:
 *   - SuperUser: always allowed
 *   - Admin / Owner (org role): allowed on any document in their org
 *   - Creator: always allowed on own documents
 *   - Collaborator with 'edit' permission: allowed
 *   - Everyone else (including viewers of an organization or project
 *     document): denied
 *
 * The rule itself lives in lib/document-access.ts and is shared with the
 * Yjs WebSocket, so REST and realtime editing cannot drift apart.
 */
export function requireDocumentEditAccess() {
  return async function checkDocumentEditAccess(request: FastifyRequest, reply: FastifyReply) {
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

    const { id } = request.params as { id: string };
    if (!id) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Document id is required',
          details: [],
          request_id: request.id,
        },
      });
    }

    // Load document if not already loaded by a prior middleware
    let doc = (request as any).document;
    if (!doc) {
      const isUuid = UUID_REGEX.test(id);
      const condition = isUuid
        ? eq(briefDocuments.id, id)
        : eq(briefDocuments.slug, id);

      const [found] = await db
        .select()
        .from(briefDocuments)
        .where(condition)
        .limit(1);

      if (!found) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Document not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      doc = found;
      (request as any).document = doc;
    }

    // Org isolation
    if (doc.org_id !== request.user.org_id && !request.user.is_superuser) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Document not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    // The shared rule (lib/document-access.ts), also used by the WebSocket.
    const access = await computeDocumentAccess(doc, request.user);
    if (access.canEdit) return;

    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: 'You do not have permission to modify this document',
        details: [],
        request_id: request.id,
      },
    });
  };
}
