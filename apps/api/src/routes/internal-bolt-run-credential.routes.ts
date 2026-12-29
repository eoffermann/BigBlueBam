/**
 * Internal run-credential exchange for Bolt automation actions.
 *
 *   POST   /internal/bolt/run-credential   { automation_id, org_id, execution_id }
 *   DELETE /internal/bolt/run-credential/:key_id
 *
 * The worker calls POST once per execution, before it runs the automation's
 * MCP-tool actions, and sends the returned token to mcp-server /tools/call
 * as the identity the tools act as. The token is a short-lived key for the
 * person who last wrote the automation's actions, pinned to the automation
 * org, and it is issued only while execution_id is a running execution of
 * that automation (see services/bolt-run-credential.service.ts for every
 * rule). DELETE revokes it when the execution ends.
 *
 * Authenticated by INTERNAL_SERVICE_SECRET (X-Internal-Service-Secret or
 * X-Internal-Secret). Unlike some older internal routes this one refuses to
 * serve at all when the secret is not configured. It is meant for the
 * worker on the internal network only; the public nginx confs answer 404 for
 * /b3/api/internal/bolt/.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../env.js';
import {
  decideRunIdentity,
  loadRunIdentityFacts,
  mintRunCredential,
  revokeRunCredential,
} from '../services/bolt-run-credential.service.js';

function secretMatches(provided: string, configured: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(configured, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

async function requireConfiguredInternalSecret(request: FastifyRequest, reply: FastifyReply) {
  const configured = env.INTERNAL_SERVICE_SECRET;
  if (!configured) {
    return reply.status(503).send({
      error: {
        code: 'INTERNAL_NOT_CONFIGURED',
        message: 'INTERNAL_SERVICE_SECRET is not configured on the api',
        details: [],
        request_id: request.id,
      },
    });
  }
  const header =
    request.headers['x-internal-service-secret'] ?? request.headers['x-internal-secret'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided || !secretMatches(provided, configured)) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing internal service secret',
        details: [],
        request_id: request.id,
      },
    });
  }
}

const mintBody = z.object({
  automation_id: z.string().uuid(),
  org_id: z.string().uuid(),
  execution_id: z.string().uuid(),
});

const revokeParams = z.object({
  key_id: z.string().uuid(),
});

export default async function internalBoltRunCredentialRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/internal/bolt/run-credential',
    { preHandler: [requireConfiguredInternalSecret] },
    async (request, reply) => {
      const parsed = mintBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'automation_id, org_id and execution_id must be UUIDs',
            details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), issue: i.message })),
            request_id: request.id,
          },
        });
      }
      const { automation_id, org_id, execution_id } = parsed.data;

      const facts = await loadRunIdentityFacts(automation_id, execution_id);
      const decision = decideRunIdentity({ orgId: org_id, executionId: execution_id }, facts);
      if (!decision.ok) {
        request.log.warn(
          { automation_id, org_id, execution_id, code: decision.code },
          'bolt run credential refused',
        );
        return reply.status(decision.status).send({
          error: {
            code: decision.code,
            message: decision.message,
            details: [],
            request_id: request.id,
          },
        });
      }

      const minted = await mintRunCredential(decision);
      // user_id is who the actions act as (the last author of the actions);
      // owner_id is the automation creator. Both go in the log.
      request.log.info(
        {
          automation_id,
          org_id,
          execution_id,
          user_id: decision.userId,
          owner_id: decision.ownerId,
          key_id: minted.keyId,
          scope: decision.scope,
        },
        'bolt run credential minted',
      );
      return reply.status(201).send({
        data: {
          token: minted.token,
          key_id: minted.keyId,
          expires_at: minted.expiresAt.toISOString(),
          user_id: decision.userId,
          org_id: decision.orgId,
          scope: decision.scope,
        },
      });
    },
  );

  fastify.delete(
    '/internal/bolt/run-credential/:key_id',
    { preHandler: [requireConfiguredInternalSecret] },
    async (request, reply) => {
      const parsed = revokeParams.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'key_id must be a UUID',
            details: [],
            request_id: request.id,
          },
        });
      }
      const removed = await revokeRunCredential(parsed.data.key_id);
      if (!removed) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Run credential not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      return reply.status(204).send();
    },
  );
}
