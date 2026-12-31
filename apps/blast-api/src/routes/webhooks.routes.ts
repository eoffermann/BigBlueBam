import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../env.js';
import * as webhookService from '../services/webhook.service.js';

const bounceSchema = z.object({
  message_id: z.string().optional(),
  email: z.string().email().optional(),
  bounce_type: z.enum(['hard', 'soft', 'complaint']),
  reason: z.string().optional(),
});

const complaintSchema = z.object({
  message_id: z.string().optional(),
  email: z.string().email().optional(),
});

let webhookSecretWarningLogged = false;

/** Constant-time string compare that does not leak the length either. */
function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Check the X-Webhook-Secret header against BLAST_WEBHOOK_SECRET.
 *
 * Fail closed: when BLAST_WEBHOOK_SECRET is not set, nobody can prove they
 * are the email provider, so both webhooks answer 503 and record nothing.
 * Set the secret on blast-api and send it from the provider in the
 * X-Webhook-Secret header (docs/apps/blast/help.md, "Provider webhooks").
 */
async function validateWebhookSecret(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const configuredSecret = env.BLAST_WEBHOOK_SECRET;

  if (!configuredSecret) {
    return reply.status(503).send({
      error: {
        code: 'BLAST_WEBHOOK_UNCONFIGURED',
        message:
          'Bounce and complaint webhooks are turned off: BLAST_WEBHOOK_SECRET is not set on blast-api.',
        details: [],
        request_id: request.id,
      },
    });
  }

  const header = request.headers['x-webhook-secret'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided || !timingSafeStringEqual(provided, configuredSecret)) {
    return reply.status(401).send({
      error: {
        code: 'WEBHOOK_AUTH_FAILED',
        message: 'Invalid or missing X-Webhook-Secret header.',
        details: [],
        request_id: request.id,
      },
    });
  }
}

/**
 * Webhook routes for inbound SMTP provider notifications.
 * Secured via the X-Webhook-Secret header; refused while BLAST_WEBHOOK_SECRET
 * is not configured. Rate-limited to prevent abuse.
 */
export default async function webhookRoutes(fastify: FastifyInstance) {
  // Said once at startup. Readiness is not affected: Blast works without
  // provider webhooks, it just records no bounces or complaints.
  if (!env.BLAST_WEBHOOK_SECRET && !webhookSecretWarningLogged) {
    fastify.log.warn(
      'BLAST_WEBHOOK_SECRET is not configured, so the bounce and complaint webhooks ' +
        'refuse every request (503). Set it on blast-api and send it from the email ' +
        'provider in the X-Webhook-Secret header.',
    );
    webhookSecretWarningLogged = true;
  }

  // POST /webhooks/bounce
  fastify.post(
    '/webhooks/bounce',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      preHandler: [validateWebhookSecret],
    },
    async (request, reply) => {
      const body = bounceSchema.parse(request.body);
      const result = await webhookService.processBounce(body);
      return reply.send({ data: result });
    },
  );

  // POST /webhooks/complaint
  fastify.post(
    '/webhooks/complaint',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      preHandler: [validateWebhookSecret],
    },
    async (request, reply) => {
      const body = complaintSchema.parse(request.body);
      const result = await webhookService.processComplaint(body);
      return reply.send({ data: result });
    },
  );
}
