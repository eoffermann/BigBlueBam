import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { normalizeUploadMime } from '@bigbluebam/shared';
import { env } from '../env.js';
import { uploadFile } from '../services/upload.service.js';
import { requireHelpdeskAuth } from '../plugins/auth.js';

// @fastify/multipart is registered at the root in server.ts so both this
// route and the ticket-scoped attachments route share a single plugin
// instance. File size is capped here per-request (25 MB for the generic
// upload bucket) and the attachments route enforces its own 10 MB cap.
const MAX_FILE_SIZE = 26214400; // 25MB

const ALLOWED_MIME_PREFIXES = ['image/'];
const ALLOWED_MIME_EXACT = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
];

// Document types a browser can run (SVG, HTML, XML) and malformed type
// strings are refused by the shared normalizeUploadMime before the allow-list.
function isAllowedMimeType(mimeType: string): boolean {
  const essence = normalizeUploadMime(mimeType);
  if (!essence) return false;
  if (ALLOWED_MIME_PREFIXES.some((prefix) => essence.startsWith(prefix))) return true;
  if (ALLOWED_MIME_EXACT.includes(essence)) return true;
  return false;
}

export default async function helpdeskUploadRoutes(fastify: FastifyInstance) {
  // POST /helpdesk/upload — accept multipart file upload, store in MinIO
  fastify.post(
    '/helpdesk/upload',
    { preHandler: [requireHelpdeskAuth] },
    async (request, reply) => {
      // Every stored file belongs to the customer's org. A customer account
      // with no org (created before org scoping) cannot upload until it is
      // linked to one.
      const orgId = request.helpdeskUser!.org_id;
      if (!orgId) {
        return reply.status(403).send({
          error: {
            code: 'ORG_REQUIRED',
            message: 'Your helpdesk account is not linked to an organization, so files cannot be attached. Please contact support.',
            details: [],
            request_id: request.id,
          },
        });
      }

      const file = await request.file();

      if (!file) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'No file provided',
            details: [],
            request_id: request.id,
          },
        });
      }

      const contentType = normalizeUploadMime(file.mimetype) ?? file.mimetype;

      if (!isAllowedMimeType(contentType)) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: `File type "${contentType}" is not allowed`,
            details: [],
            request_id: request.id,
          },
        });
      }

      const buffer = await file.toBuffer();

      if (buffer.length > MAX_FILE_SIZE) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: `File exceeds maximum size of ${MAX_FILE_SIZE} bytes`,
            details: [],
            request_id: request.id,
          },
        });
      }

      const uuid = randomUUID();
      const safeFilename = file.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      // Keys carry the customer's org so the api's GET /files/* serves the
      // object only to that org (orgId was checked above).
      const key = `helpdesk/${orgId}/${uuid}-${safeFilename}`;

      await uploadFile(env.S3_BUCKET, key, buffer, contentType);

      // Return proxy URL through API
      const url = `/files/${key}`;

      return reply.status(201).send({
        data: {
          url,
          key,
          filename: file.filename,
          content_type: contentType,
          size_bytes: buffer.length,
        },
      });
    },
  );
}
