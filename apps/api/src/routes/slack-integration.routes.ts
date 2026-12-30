import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { slackIntegrations } from '../db/schema/slack-integrations.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { validateExternalUrl } from '../lib/url-validator.js';
import { safeFetch, OutboundUrlError } from '@bigbluebam/shared/outbound-url';
import { requireProjectOrOrgAdmin } from '../middleware/authorize.js';

// ─────────────────────────────────────────────────────────────────────────
// Slack integration CRUD (per-project, admin-gated)
// ─────────────────────────────────────────────────────────────────────────
// GET  /projects/:id/slack-integration       — current config or null
// PUT  /projects/:id/slack-integration       — upsert
// POST /projects/:id/slack-integration/test  — send test message
// DELETE /projects/:id/slack-integration     — disconnect
//
// Every route requires the project to be in the caller's org and the
// caller to be an org owner/admin or a project admin
// (requireProjectOrOrgAdmin); mutations also need read_write scope.
//
// The incoming-webhook URL, slash-command token and signing secret are
// credentials. They are write-only: responses carry has_* flags and a short
// hint of the webhook URL instead of the stored values. A PUT that omits one
// of them keeps the stored value; null (or '') clears the token or secret.

const optionalSecret = z
  .string()
  .max(500)
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));

const upsertSchema = z.object({
  webhook_url: z.string().url().optional(),
  notify_on_task_created: z.boolean().optional(),
  notify_on_task_completed: z.boolean().optional(),
  notify_on_sprint_started: z.boolean().optional(),
  notify_on_sprint_completed: z.boolean().optional(),
  slash_command_token: optionalSecret,
  signing_secret: optionalSecret,
  enabled: z.boolean().optional(),
});

type SlackIntegrationRow = typeof slackIntegrations.$inferSelect;

/** Scheme, host and the last four characters, e.g. https://hooks.slack.com/...abcd */
export function webhookUrlHint(url: string): string {
  const tail = url.slice(-4);
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/...${tail}`;
  } catch {
    return `...${tail}`;
  }
}

/** The Slack integration as returned to clients: stored credentials masked. */
export function toPublicSlackIntegration(row: SlackIntegrationRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    notify_on_task_created: row.notify_on_task_created,
    notify_on_task_completed: row.notify_on_task_completed,
    notify_on_sprint_started: row.notify_on_sprint_started,
    notify_on_sprint_completed: row.notify_on_sprint_completed,
    enabled: row.enabled,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_webhook_url: Boolean(row.webhook_url),
    webhook_url_hint: row.webhook_url ? webhookUrlHint(row.webhook_url) : null,
    has_slash_command_token: Boolean(row.slash_command_token),
    has_signing_secret: Boolean(row.signing_secret),
  };
}

export default async function slackIntegrationRoutes(fastify: FastifyInstance) {
  fastify.get<{ Params: { id: string } }>(
    '/projects/:id/slack-integration',
    {
      preHandler: [
        requireAuth,
        requireProjectOrOrgAdmin(),
        fastify.requireCan('bam.project_slack_integration.get'),
      ],
    },
    async (request, reply) => {
      const [row] = await db
        .select()
        .from(slackIntegrations)
        .where(eq(slackIntegrations.project_id, request.params.id))
        .limit(1);
      return reply.send({ data: row ? toPublicSlackIntegration(row) : null });
    },
  );

  fastify.put<{ Params: { id: string } }>(
    '/projects/:id/slack-integration',
    {
      preHandler: [
        requireAuth,
        requireProjectOrOrgAdmin(),
        fastify.requireCan('bam.project_slack_integration.update'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const data = upsertSchema.parse(request.body);
      const userId = request.user!.id;

      // SSRF protection: reject private/internal URLs (BAM-020)
      if (data.webhook_url !== undefined) {
        const urlCheck = validateExternalUrl(data.webhook_url);
        if (!urlCheck.safe) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid webhook URL: ${urlCheck.reason}`,
              details: [{ field: 'webhook_url', issue: urlCheck.reason }],
              request_id: request.id,
            },
          });
        }
      }

      const [existing] = await db
        .select()
        .from(slackIntegrations)
        .where(eq(slackIntegrations.project_id, request.params.id))
        .limit(1);

      if (existing) {
        const updateValues: Record<string, unknown> = {
          updated_at: new Date(),
        };
        if (data.webhook_url !== undefined) updateValues.webhook_url = data.webhook_url;
        if (data.notify_on_task_created !== undefined) updateValues.notify_on_task_created = data.notify_on_task_created;
        if (data.notify_on_task_completed !== undefined) updateValues.notify_on_task_completed = data.notify_on_task_completed;
        if (data.notify_on_sprint_started !== undefined) updateValues.notify_on_sprint_started = data.notify_on_sprint_started;
        if (data.notify_on_sprint_completed !== undefined) updateValues.notify_on_sprint_completed = data.notify_on_sprint_completed;
        if (data.slash_command_token !== undefined) updateValues.slash_command_token = data.slash_command_token;
        if (data.signing_secret !== undefined) updateValues.signing_secret = data.signing_secret;
        if (data.enabled !== undefined) updateValues.enabled = data.enabled;

        const [updated] = await db
          .update(slackIntegrations)
          .set(updateValues)
          .where(eq(slackIntegrations.project_id, request.params.id))
          .returning();
        return reply.send({ data: updated ? toPublicSlackIntegration(updated) : null });
      }

      if (data.webhook_url === undefined) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'webhook_url is required to connect Slack',
            details: [{ field: 'webhook_url', issue: 'required' }],
            request_id: request.id,
          },
        });
      }

      const [created] = await db
        .insert(slackIntegrations)
        .values({
          project_id: request.params.id,
          webhook_url: data.webhook_url,
          notify_on_task_created: data.notify_on_task_created ?? true,
          notify_on_task_completed: data.notify_on_task_completed ?? true,
          notify_on_sprint_started: data.notify_on_sprint_started ?? true,
          notify_on_sprint_completed: data.notify_on_sprint_completed ?? true,
          slash_command_token: data.slash_command_token ?? null,
          signing_secret: data.signing_secret ?? null,
          enabled: data.enabled ?? true,
          created_by: userId,
        })
        .returning();
      return reply.status(201).send({ data: created ? toPublicSlackIntegration(created) : null });
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/projects/:id/slack-integration/test',
    {
      preHandler: [
        requireAuth,
        requireProjectOrOrgAdmin(),
        fastify.requireCan('bam.project_slack_integration_test.create'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const [row] = await db
        .select()
        .from(slackIntegrations)
        .where(eq(slackIntegrations.project_id, request.params.id))
        .limit(1);

      if (!row) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'No Slack integration configured for this project',
            details: [],
            request_id: request.id,
          },
        });
      }

      // SSRF protection: re-validate stored URL before making request (BAM-020)
      const urlCheck = validateExternalUrl(row.webhook_url);
      if (!urlCheck.safe) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Stored webhook URL is unsafe: ${urlCheck.reason}`,
            details: [{ field: 'webhook_url', issue: urlCheck.reason }],
            request_id: request.id,
          },
        });
      }

      try {
        const res = await safeFetch(
          row.webhook_url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: `:wave: BigBlueBam test message from *${request.user!.display_name}* — your Slack integration is wired up.`,
            }),
          },
          { maxRedirects: 0, timeoutMs: 10_000 },
        );
        await res.body?.cancel().catch(() => {});
        return reply.send({ data: { ok: res.ok, status: res.status } });
      } catch (err) {
        return reply.status(502).send({
          error: {
            code: 'SLACK_WEBHOOK_FAILED',
            message:
              err instanceof OutboundUrlError
                ? `Webhook URL is not allowed: ${err.reason}`
                : 'Failed to post to Slack webhook',
            details: [],
            request_id: request.id,
          },
        });
      }
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    '/projects/:id/slack-integration',
    {
      preHandler: [
        requireAuth,
        requireProjectOrOrgAdmin(),
        fastify.requireCan('bam.project_slack_integration.delete'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const [deleted] = await db
        .delete(slackIntegrations)
        .where(eq(slackIntegrations.project_id, request.params.id))
        .returning();

      if (!deleted) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'No Slack integration configured for this project',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: { success: true } });
    },
  );
}
