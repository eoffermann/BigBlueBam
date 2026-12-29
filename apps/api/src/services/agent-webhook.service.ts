import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type { Redis } from 'ioredis';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { agentRunners } from '../db/schema/agent-runners.js';
import { users } from '../db/schema/users.js';
import { agentWebhookDeliveries } from '../db/schema/agent-webhook-deliveries.js';
import { validateWebhookUrl } from '../lib/webhook-url-validator.js';
import { serviceAccountUserAllowed } from './service-account-standing.js';

// The dispatcher worker signs outbound deliveries with the runner's
// plaintext secret. We stash it in Redis at configure/rotate time so the
// worker has something to sign with (the DB only stores the argon2
// hash). The key has no TTL; deletes happen on reconfigure / rotate /
// disable.
const SECRET_REDIS_KEY_PREFIX = 'agent_webhook_secret:';

/**
 * Agent webhook service (AGENTIC_TODO §20, Wave 5).
 *
 * Drives the configure / rotate / list / redeliver flows that back the
 * `agent_webhook_*` MCP tools and REST routes. The actual outbound POST
 * lives in the worker (apps/worker/src/jobs/agent-webhook-dispatch.job.ts);
 * this service is the control plane only.
 *
 * Secret lifecycle:
 *   - Plaintext secret is returned exactly once at configure or rotate
 *     time. Server stores an argon2id hash.
 *   - Rotation never re-reveals the predecessor — callers that lose a
 *     secret must rotate. There is no "copy of current secret" endpoint.
 */

export interface ConfigureInput {
  webhook_url: string;
  event_filter: string[];
  enabled?: boolean;
}

/** The signed-in caller of a webhook control-plane operation. */
export interface WebhookActor {
  id: string;
  org_id: string;
  role: string;
  is_superuser: boolean;
}

export type ConfigureResult =
  | { ok: true; runner_id: string; webhook_url: string; event_filter: string[]; enabled: boolean; plaintext_secret: string }
  | { ok: false; code: 'NOT_AN_AGENT' | 'UNSAFE_URL' | 'CROSS_ORG' | 'RUNNER_NOT_FOUND' | 'FORBIDDEN'; reason?: string };

export type RotateResult =
  | { ok: true; runner_id: string; plaintext_secret: string }
  | { ok: false; code: 'RUNNER_NOT_FOUND' | 'CROSS_ORG' | 'WEBHOOK_NOT_CONFIGURED' | 'FORBIDDEN' };

const MEMBER_OR_ABOVE: ReadonlySet<string> = new Set(['member', 'admin', 'owner']);

/** Roles allowed to manage any agent runner webhook at all. */
export function canHoldWebhookControl(actor: Pick<WebhookActor, 'role' | 'is_superuser'>): boolean {
  return actor.is_superuser || MEMBER_OR_ABOVE.has(actor.role);
}

/**
 * Who may configure, rotate, list deliveries for and redeliver a runner's
 * webhook: the runner itself (its service account), the person who created
 * that service account while they are a member or above, org admins and
 * owners, and SuperUsers. A service account acting here (the runner itself,
 * or one that created another runner's account) must also be in standing:
 * its creator still a member or above in the org (service-account-standing.ts).
 * This is the one place that encodes the rule; it holds whatever
 * BBB_PERMISSIONS_ENFORCE is set to.
 */
export function canManageRunnerWebhook(
  actor: WebhookActor,
  runner: { user_id: string; creator_id: string | null },
  actorInStanding: boolean,
): boolean {
  if (actor.is_superuser || actor.role === 'admin' || actor.role === 'owner') return true;
  if (!actorInStanding) return false;
  if (actor.id === runner.user_id) return true;
  if (!MEMBER_OR_ABOVE.has(actor.role)) return false;
  return runner.creator_id !== null && runner.creator_id === actor.id;
}

/** The creator (users.created_by) of a runner's service account. */
async function loadRunnerCreator(runnerUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ created_by: users.created_by })
    .from(users)
    .where(eq(users.id, runnerUserId))
    .limit(1);
  return row?.created_by ?? null;
}

/** Whether the actor may act in its org (service accounts: creator still member or above). */
function actorInStanding(actor: WebhookActor): Promise<boolean> {
  if (actor.is_superuser) return Promise.resolve(true);
  return serviceAccountUserAllowed(actor.id, actor.org_id);
}

export interface DeliveryListRow {
  id: string;
  runner_id: string;
  event_id: string;
  event_source: string;
  event_type: string;
  status: string;
  attempt_count: number;
  response_status_code: number | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
  next_retry_at: string | null;
}

function generatePlaintextSecret(): string {
  // 32 bytes of entropy, base64url. Prefixed so callers can recognize it.
  return `bbbhk_${randomBytes(32).toString('base64url')}`;
}

/**
 * Configure (or reconfigure) a runner's webhook. Validates the URL against
 * the SSRF guard, hashes a freshly-generated secret, and writes the
 * columns in a single UPDATE. Returns the plaintext secret exactly once.
 *
 * `event_filter` is a list of `source:event_type` strings (e.g.
 * `['bond:deal.rotting', 'bam:task.moved']`). The dispatcher hook matches
 * events against these entries; an empty list means "no subscriptions"
 * (the row stays off).
 */
export async function configureWebhook(
  runnerUserId: string,
  actor: WebhookActor,
  input: ConfigureInput,
  redis: Redis | null,
): Promise<ConfigureResult> {
  if (!canHoldWebhookControl(actor) && actor.id !== runnerUserId) {
    return { ok: false, code: 'FORBIDDEN' };
  }

  const [runner] = await db
    .select()
    .from(agentRunners)
    .where(eq(agentRunners.user_id, runnerUserId))
    .limit(1);

  if (!runner) {
    return { ok: false, code: 'RUNNER_NOT_FOUND' };
  }
  if (runner.org_id !== actor.org_id) {
    return { ok: false, code: 'CROSS_ORG' };
  }
  const creatorId = await loadRunnerCreator(runner.user_id);
  if (
    !canManageRunnerWebhook(
      actor,
      { user_id: runner.user_id, creator_id: creatorId },
      await actorInStanding(actor),
    )
  ) {
    return { ok: false, code: 'FORBIDDEN' };
  }

  const urlCheck = validateWebhookUrl(input.webhook_url);
  if (!urlCheck.safe) {
    return { ok: false, code: 'UNSAFE_URL', reason: urlCheck.reason };
  }

  const plaintext = generatePlaintextSecret();
  const hash = await argon2.hash(plaintext);

  await db
    .update(agentRunners)
    .set({
      webhook_url: input.webhook_url,
      webhook_secret_hash: hash,
      webhook_event_filter: input.event_filter,
      webhook_enabled: input.enabled ?? true,
      // Reset failure counters so a reconfigure lifts any circuit-breaker
      // auto-disable from the previous configuration.
      webhook_consecutive_failures: 0,
      updated_at: new Date(),
    })
    .where(eq(agentRunners.id, runner.id));

  // Stash the plaintext in Redis so the worker dispatcher can sign. No
  // TTL; the overwrite on the next rotate is the only way to retire it.
  if (redis) {
    try {
      await redis.set(`${SECRET_REDIS_KEY_PREFIX}${runner.id}`, plaintext);
    } catch {
      // Caller already committed the hash to the DB; a Redis outage
      // means the dispatcher will fail-closed with "secret missing",
      // which is operator-visible and recoverable via rotate.
    }
  }

  return {
    ok: true,
    runner_id: runner.id,
    webhook_url: input.webhook_url,
    event_filter: input.event_filter,
    enabled: input.enabled ?? true,
    plaintext_secret: plaintext,
  };
}

/**
 * Rotate the per-runner HMAC secret. The old secret is invalidated
 * immediately; there is no grace window (§20 is simpler than the
 * bbam_ API-key rotation flow). Callers that need zero-downtime rollover
 * should rotate during a maintenance window.
 */
export async function rotateWebhookSecret(
  runnerUserId: string,
  actor: WebhookActor,
  redis: Redis | null,
): Promise<RotateResult> {
  if (!canHoldWebhookControl(actor) && actor.id !== runnerUserId) {
    return { ok: false, code: 'FORBIDDEN' };
  }

  const [runner] = await db
    .select()
    .from(agentRunners)
    .where(eq(agentRunners.user_id, runnerUserId))
    .limit(1);

  if (!runner) {
    return { ok: false, code: 'RUNNER_NOT_FOUND' };
  }
  if (runner.org_id !== actor.org_id) {
    return { ok: false, code: 'CROSS_ORG' };
  }
  const creatorId = await loadRunnerCreator(runner.user_id);
  if (
    !canManageRunnerWebhook(
      actor,
      { user_id: runner.user_id, creator_id: creatorId },
      await actorInStanding(actor),
    )
  ) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  if (!runner.webhook_url) {
    return { ok: false, code: 'WEBHOOK_NOT_CONFIGURED' };
  }

  const plaintext = generatePlaintextSecret();
  const hash = await argon2.hash(plaintext);

  await db
    .update(agentRunners)
    .set({
      webhook_secret_hash: hash,
      updated_at: new Date(),
    })
    .where(eq(agentRunners.id, runner.id));

  // Overwrite the Redis plaintext atomically from the caller's POV. The
  // predecessor is immediately invalidated; receivers that were mid-retry
  // will see signature mismatches until they swap in the new secret.
  if (redis) {
    try {
      await redis.set(`${SECRET_REDIS_KEY_PREFIX}${runner.id}`, plaintext);
    } catch {
      // See configureWebhook for the failure posture.
    }
  }

  return { ok: true, runner_id: runner.id, plaintext_secret: plaintext };
}

/**
 * List recent webhook deliveries. Filters optionally by runner_id and
 * status. Paginates by `created_at DESC`; callers can pass `before` (an
 * ISO timestamp) to fetch the next page. Capped at `limit` rows per call
 * (default 50, max 200).
 */
export async function listDeliveries(
  actor: WebhookActor,
  opts: {
    runner_id?: string;
    status?: 'pending' | 'delivered' | 'failed' | 'dead_lettered';
    before?: string;
    limit?: number;
  } = {},
): Promise<DeliveryListRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const conditions = [eq(agentWebhookDeliveries.org_id, actor.org_id)];

  // Org admins and owners (and SuperUsers) see every runner's deliveries in
  // the org. Anyone else sees only the runners canManageRunnerWebhook lets
  // them manage: their own runner, or runners whose service account they
  // created (while a member or above).
  const seesAll = actor.is_superuser || actor.role === 'admin' || actor.role === 'owner';
  if (!seesAll) {
    // A service account whose creator is no longer a member or above in
    // the org manages no runner, so it sees no deliveries.
    if (!(await actorInStanding(actor))) return [];
    const ownerClause = canHoldWebhookControl(actor)
      ? or(eq(agentRunners.user_id, actor.id), eq(users.created_by, actor.id))
      : eq(agentRunners.user_id, actor.id);
    const manageable = await db
      .select({ id: agentRunners.id })
      .from(agentRunners)
      .innerJoin(users, eq(users.id, agentRunners.user_id))
      .where(and(eq(agentRunners.org_id, actor.org_id), ownerClause));
    if (manageable.length === 0) return [];
    conditions.push(
      inArray(
        agentWebhookDeliveries.runner_id,
        manageable.map((r) => r.id),
      ),
    );
  }
  if (opts.runner_id) {
    conditions.push(eq(agentWebhookDeliveries.runner_id, opts.runner_id));
  }
  if (opts.status) {
    conditions.push(eq(agentWebhookDeliveries.status, opts.status));
  }
  if (opts.before) {
    conditions.push(sql`${agentWebhookDeliveries.created_at} < ${new Date(opts.before).toISOString()}::timestamptz`);
  }

  const rows = await db
    .select()
    .from(agentWebhookDeliveries)
    .where(and(...conditions))
    .orderBy(desc(agentWebhookDeliveries.created_at))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    runner_id: r.runner_id,
    event_id: r.event_id,
    event_source: r.event_source,
    event_type: r.event_type,
    status: r.status,
    attempt_count: r.attempt_count,
    response_status_code: r.response_status_code ?? null,
    last_error: r.last_error ?? null,
    created_at: r.created_at.toISOString(),
    delivered_at: r.delivered_at ? r.delivered_at.toISOString() : null,
    next_retry_at: r.next_retry_at ? r.next_retry_at.toISOString() : null,
  }));
}

export type RedeliverResult =
  | { ok: true; id: string; status: 'pending'; enqueued_job_id: string }
  | {
      ok: false;
      code:
        | 'DELIVERY_NOT_FOUND'
        | 'CROSS_ORG'
        | 'RUNNER_WEBHOOK_DISABLED'
        | 'FORBIDDEN'
        | 'TARGET_CHANGED';
    };

/**
 * Redeliver a specific delivery row. Resets attempt_count to 0 and
 * status to `pending`, then enqueues a fresh dispatch job. The caller
 * must supply an enqueue function (the worker queue is not imported
 * here, to avoid a circular dependency between api and worker).
 *
 * A delivery is only ever sent to the URL it was made for: when the
 * runner's webhook URL has changed since (or the row predates target_url
 * being recorded), redelivery is refused with TARGET_CHANGED.
 */
export async function redeliver(
  deliveryId: string,
  actor: WebhookActor,
  enqueue: (deliveryId: string) => Promise<string>,
): Promise<RedeliverResult> {
  if (!canHoldWebhookControl(actor)) {
    return { ok: false, code: 'FORBIDDEN' };
  }

  const [row] = await db
    .select({
      delivery: agentWebhookDeliveries,
      runner_enabled: agentRunners.webhook_enabled,
      runner_org: agentRunners.org_id,
      runner_user_id: agentRunners.user_id,
      runner_url: agentRunners.webhook_url,
    })
    .from(agentWebhookDeliveries)
    .leftJoin(agentRunners, eq(agentRunners.id, agentWebhookDeliveries.runner_id))
    .where(eq(agentWebhookDeliveries.id, deliveryId))
    .limit(1);

  if (!row) {
    return { ok: false, code: 'DELIVERY_NOT_FOUND' };
  }
  if (row.delivery.org_id !== actor.org_id) {
    return { ok: false, code: 'CROSS_ORG' };
  }
  if (!row.runner_user_id) {
    return { ok: false, code: 'DELIVERY_NOT_FOUND' };
  }
  const creatorId = await loadRunnerCreator(row.runner_user_id);
  if (
    !canManageRunnerWebhook(
      actor,
      { user_id: row.runner_user_id, creator_id: creatorId },
      await actorInStanding(actor),
    )
  ) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  if (!row.runner_enabled) {
    return { ok: false, code: 'RUNNER_WEBHOOK_DISABLED' };
  }
  if (!row.delivery.target_url || row.delivery.target_url !== row.runner_url) {
    return { ok: false, code: 'TARGET_CHANGED' };
  }

  await db
    .update(agentWebhookDeliveries)
    .set({
      status: 'pending',
      attempt_count: 0,
      last_error: null,
      response_status_code: null,
      next_retry_at: new Date(),
    })
    .where(eq(agentWebhookDeliveries.id, deliveryId));

  const jobId = await enqueue(deliveryId);

  return { ok: true, id: deliveryId, status: 'pending', enqueued_job_id: jobId };
}

// ---------------------------------------------------------------------------
// Event filter matching. Runner selection and the visibility check for each
// event live in the bolt-api dispatch hook (apps/bolt-api/src/services/
// webhook-dispatch-hook.ts), the only place deliveries are created.
// ---------------------------------------------------------------------------

/**
 * Canonical "does this event match this filter list?" check. Exported
 * for unit tests and for the bolt-api hook which re-uses the same
 * semantics.
 *
 *   '*'                 → every event
 *   'bond:*'            → any event where source = 'bond'
 *   'bond:deal.rotting' → exact match on source + event_type
 */
export function eventMatchesFilter(
  filter: string[],
  source: string,
  eventType: string,
): boolean {
  if (filter.length === 0) return false;
  for (const entry of filter) {
    if (entry === '*') return true;
    const colon = entry.indexOf(':');
    if (colon < 0) continue;
    const entrySource = entry.slice(0, colon);
    const entryEvent = entry.slice(colon + 1);
    if (entrySource !== source) continue;
    if (entryEvent === '*') return true;
    if (entryEvent === eventType) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

export const __test__ = {
  generatePlaintextSecret,
};
