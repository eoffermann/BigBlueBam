import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { slackIntegrations } from '../db/schema/slack-integrations.js';
import { tasks } from '../db/schema/tasks.js';
import { phases } from '../db/schema/phases.js';
import { taskStates } from '../db/schema/task-states.js';
import { users } from '../db/schema/users.js';

// ─────────────────────────────────────────────────────────────────────────
// Slack slash command handler
// ─────────────────────────────────────────────────────────────────────────
// Slack POSTs slash commands as application/x-www-form-urlencoded. We
// parse that content type inline since the API doesn't otherwise need it.
//
// Supported: `/bbb <TASK-REF>` returns an ephemeral message with the task
// summary (status, assignee). If the ref doesn't match, returns a "not
// found" ephemeral. If empty, returns usage.
//
// Verification (every request):
//   1. The `token` field must equal the slash_command_token of at least one
//      enabled Slack integration. Slack does not say which Bam project a
//      command is "from", so the token is what scopes the request. A request
//      without a token, or with a token no enabled integration uses, gets
//      only an ephemeral "could not be verified" reply.
//   2. When a matched integration also stores a signing_secret, the request
//      must carry a valid X-Slack-Signature (HMAC-SHA256 of
//      `v0:<timestamp>:<raw body>`) with an X-Slack-Request-Timestamp no more
//      than five minutes old. Integrations whose signature check fails are
//      dropped; if none remain the request gets the same reply.
// Tasks are looked up only inside the projects of the integrations that
// passed verification.

interface SlackSlashBody {
  token?: string;
  team_id?: string;
  channel_id?: string;
  user_name?: string;
  user_id?: string;
  command?: string;
  text?: string;
  response_url?: string;
}

/** Slack rejects replays older than five minutes; so do we. */
const SIGNATURE_MAX_AGE_SECONDS = 5 * 60;

function ephemeral(text: string, attachments?: unknown[]) {
  const body: Record<string, unknown> = { response_type: 'ephemeral', text };
  if (attachments) body.attachments = attachments;
  return body;
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Verify Slack's request signature for one signing secret.
 * See https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function verifySlackSignature(
  signingSecret: string,
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > SIGNATURE_MAX_AGE_SECONDS) return false;
  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function slackWebhookRoutes(fastify: FastifyInstance) {
  // Slack posts x-www-form-urlencoded; register a parser scoped to this plugin.
  // The raw body is kept for signature verification.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (req, body, done) => {
      try {
        (req as unknown as { rawSlackBody?: string }).rawSlackBody = body as string;
        const params = new URLSearchParams(body as string);
        const obj: Record<string, string> = {};
        for (const [k, v] of params.entries()) obj[k] = v;
        done(null, obj);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  fastify.post('/webhooks/slack/command', async (request, reply) => {
    const body = (request.body ?? {}) as SlackSlashBody;
    const text = (body.text ?? '').trim();
    const token = typeof body.token === 'string' ? body.token : '';

    // Answered with HTTP 200 so Slack shows this text to the person who ran
    // the command (Slack replaces any non-200 reply with a generic error).
    // The reply carries no task data.
    const unverified = () =>
      reply.send(
        ephemeral(
          'This Slack command could not be verified. In BigBlueBam, open Settings > Integrations > Slack for the project and check that the integration is enabled and that the verification token and signing secret match your Slack app.',
        ),
      );

    if (!token) return unverified();

    const matched = await db
      .select({
        id: slackIntegrations.id,
        project_id: slackIntegrations.project_id,
        signing_secret: slackIntegrations.signing_secret,
      })
      .from(slackIntegrations)
      .where(and(eq(slackIntegrations.slash_command_token, token), eq(slackIntegrations.enabled, true)));

    const rawBody = (request as unknown as { rawSlackBody?: string }).rawSlackBody ?? '';
    const timestamp = headerValue(request, 'x-slack-request-timestamp');
    const signature = headerValue(request, 'x-slack-signature');
    const verified = matched.filter(
      (i) => !i.signing_secret || verifySlackSignature(i.signing_secret, rawBody, timestamp, signature),
    );

    if (verified.length === 0) return unverified();

    if (!text) {
      return reply.send(ephemeral('Usage: /bbb <TASK-REF>, e.g. /bbb MAGE-38'));
    }

    // Normalize: Slack sometimes wraps bare words in <...> link syntax.
    const ref = text.replace(/^<|>$/g, '').toUpperCase();
    const projectIds = [...new Set(verified.map((i) => i.project_id))];

    const [task] = await db
      .select({
        id: tasks.id,
        human_id: tasks.human_id,
        title: tasks.title,
        assignee_id: tasks.assignee_id,
        phase_id: tasks.phase_id,
        state_id: tasks.state_id,
        project_id: tasks.project_id,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.human_id, ref),
          projectIds.length === 1 ? eq(tasks.project_id, projectIds[0]!) : inArray(tasks.project_id, projectIds),
        ),
      )
      .limit(1);

    if (!task) {
      return reply.send(ephemeral(`Task ${ref} not found.`));
    }

    // Enrich with phase/state/assignee display values. Each lookup is
    // guarded so a missing reference doesn't break the response.
    let statusLabel = 'Unknown';
    if (task.state_id) {
      const [state] = await db
        .select({ name: taskStates.name })
        .from(taskStates)
        .where(eq(taskStates.id, task.state_id))
        .limit(1);
      if (state) statusLabel = state.name;
    } else if (task.phase_id) {
      const [phase] = await db
        .select({ name: phases.name })
        .from(phases)
        .where(eq(phases.id, task.phase_id))
        .limit(1);
      if (phase) statusLabel = phase.name;
    }

    let assigneeLabel = 'Unassigned';
    if (task.assignee_id) {
      const [user] = await db
        .select({ display_name: users.display_name })
        .from(users)
        .where(eq(users.id, task.assignee_id))
        .limit(1);
      if (user) assigneeLabel = user.display_name;
    }

    return reply.send({
      response_type: 'ephemeral',
      text: `*${task.human_id}*: ${task.title}`,
      attachments: [
        {
          text: `Status: ${statusLabel}\nAssignee: ${assigneeLabel}`,
          color: '#36a64f',
        },
      ],
    });
  });
}
