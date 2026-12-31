// §1 Wave 5 banter subs - pattern-match consumer.
//
// Subscribes to the Redis `banter:events` channel (the same fan-out used
// by the browser realtime WebSocket), filters for `message.created`
// payloads, and for each incoming message:
//
//   1. Loads active subscriptions for the channel from banter_agent_subscriptions.
//   2. Evaluates each subscription's pattern_spec against the message content.
//   3. Checks the §15 agent_policies row: enabled AND channel in
//      channel_subscriptions. If either fails, drop silently.
//   4. Runs can_access(subscriber_user_id, 'banter.channel', channel_id)
//      in the subscription's org via the api's internal preflight route
//      (POST /internal/visibility/can-access, service secret). If denied or
//      the preflight fails, drop silently and increment an internal counter.
//      This re-checks the subscriber's access on every match, so an agent
//      removed from a channel stops receiving its messages.
//   5. Rate-limits: per-subscription hourly cap and per-subscriber hourly
//      ceiling across all subs. If either is exceeded, drop.
//   6. Otherwise, publishes banter.message.matched to Bolt ingest with
//      the payload schema defined in event-catalog.ts.
//   7. Bumps match_count and last_matched_at on the subscription row.
//
// This runs as a long-lived Redis subscriber rather than a BullMQ queue
// worker because the existing realtime bus is a pub/sub channel, not a
// queue. Each worker instance subscribes; if the stack runs multiple
// worker replicas, each evaluates the same message and the rate-limit
// INCR key is the cross-instance dedup mechanism (best-effort - a single
// subscription that matches in two workers within the same millisecond
// can double-fire). Perfect dedup would require a Redis SETNX guard per
// (subscription_id, message_id); Wave 5 §1 accepts the duplicate risk in
// favor of simplicity.

import type Redis from 'ioredis';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import {
  evaluateBanterPattern,
  publishBoltEvent,
  type BanterPatternSpec,
} from '@bigbluebam/shared';
import { getDb } from '../utils/db.js';

// ---------------------------------------------------------------------------
// Tuning knobs
// ---------------------------------------------------------------------------

const DEFAULT_PER_SUBSCRIBER_HOURLY_CAP = 300;
// How long to consider a per-subscription rate-limit key alive in Redis.
const RATE_LIMIT_EXPIRE_SECONDS = 3600;
// Upper bound on one can_access preflight round-trip. A timeout drops the match.
export const CAN_ACCESS_TIMEOUT_MS = 5000;

// Internal counters. Exported for tests only.
export const internalCounters = {
  events_seen: 0,
  events_non_message: 0,
  subs_matched: 0,
  dropped_policy_disabled: 0,
  dropped_policy_channel_not_subscribed: 0,
  dropped_can_access_denied: 0,
  dropped_can_access_error: 0,
  dropped_rate_limit_sub: 0,
  dropped_rate_limit_subscriber: 0,
  emitted: 0,
};

// ---------------------------------------------------------------------------
// Types (keep in sync with banter-api's broadcastToChannel payload)
// ---------------------------------------------------------------------------

interface BanterEnvelope {
  room: string;
  event: {
    type: string;
    data: Record<string, unknown>;
    timestamp: string;
  };
}

interface MessageCreatedPayload {
  message: {
    id: string;
    channel_id: string;
    author_id: string;
    content_plain?: string;
    content?: string;
  };
}

interface ActiveSubscriptionRow {
  id: string;
  org_id: string;
  subscriber_user_id: string;
  channel_id: string;
  pattern_spec: BanterPatternSpec;
  rate_limit_per_hour: number;
}

// ---------------------------------------------------------------------------
// Dependencies injected at construction so tests can swap them out.
// ---------------------------------------------------------------------------

export interface PatternMatchDeps {
  /** Query active subs for a channel. */
  listActiveSubscriptions: (channelId: string) => Promise<ActiveSubscriptionRow[]>;
  /** Look up §15 agent_policy row. Null when the row is missing. */
  loadAgentPolicy: (
    agentUserId: string,
  ) => Promise<{ enabled: boolean; channel_subscriptions: string[] } | null>;
  /**
   * Run the visibility preflight. Returns true when the subscriber can see
   * the channel, evaluated in the subscription's org.
   */
  canAccessChannel: (subscriberUserId: string, channelId: string, orgId?: string) => Promise<boolean>;
  /** Check + increment per-subscription hourly rate-limit; returns true when OK. */
  checkRateLimitSub: (subscriptionId: string, capPerHour: number) => Promise<boolean>;
  /** Check + increment per-subscriber hourly ceiling; returns true when OK. */
  checkRateLimitSubscriber: (
    subscriberUserId: string,
    ceilingPerHour: number,
  ) => Promise<boolean>;
  /** Publish the matched event. */
  publishMatched: (payload: MatchedEventPayload, orgId: string) => Promise<void>;
  /** Bump match_count + last_matched_at. */
  markMatched: (subscriptionId: string) => Promise<void>;
  logger: Logger;
  perSubscriberHourlyCap?: number;
}

export interface MatchedEventPayload {
  message: {
    id: string;
    channel_id: string;
    author_id: string;
    content: string;
  };
  match: {
    subscription_id: string;
    subscriber_user_id: string;
    pattern_kind: BanterPatternSpec['kind'];
    matched_text: string;
    matched_at: string;
  };
  org: { id: string };
}

// ---------------------------------------------------------------------------
// Core handler: one incoming realtime message -> zero-or-more Bolt events.
// Exported for unit tests.
// ---------------------------------------------------------------------------

export async function handleIncomingMessage(
  raw: BanterEnvelope,
  deps: PatternMatchDeps,
): Promise<void> {
  internalCounters.events_seen += 1;

  if (raw?.event?.type !== 'message.created') {
    internalCounters.events_non_message += 1;
    return;
  }
  const payload = raw.event.data as unknown as MessageCreatedPayload;
  const message = payload?.message;
  if (!message || !message.id || !message.channel_id) return;

  const content = message.content_plain ?? message.content ?? '';
  if (content.length === 0) return;

  const subs = await deps.listActiveSubscriptions(message.channel_id);
  if (subs.length === 0) return;

  const perSubscriberCap = deps.perSubscriberHourlyCap ?? DEFAULT_PER_SUBSCRIBER_HOURLY_CAP;
  const matchedAt = new Date().toISOString();

  for (const sub of subs) {
    try {
      // 1. Pattern evaluation.
      const outcome = evaluateBanterPattern(sub.pattern_spec, content);
      if (!outcome.matched || !outcome.matched_text) continue;
      internalCounters.subs_matched += 1;

      // Self-matches: don't fire when the author IS the subscriber.
      if (message.author_id === sub.subscriber_user_id) continue;

      // 2. §15 agent_policy gate.
      const policy = await deps.loadAgentPolicy(sub.subscriber_user_id);
      if (policy) {
        if (!policy.enabled) {
          internalCounters.dropped_policy_disabled += 1;
          continue;
        }
        if (
          Array.isArray(policy.channel_subscriptions) &&
          policy.channel_subscriptions.length > 0 &&
          !policy.channel_subscriptions.includes(sub.channel_id)
        ) {
          internalCounters.dropped_policy_channel_not_subscribed += 1;
          continue;
        }
      }

      // 3. Privacy preflight: can the subscriber see the channel?
      let accessOk = false;
      try {
        accessOk = await deps.canAccessChannel(sub.subscriber_user_id, sub.channel_id, sub.org_id);
      } catch (err) {
        internalCounters.dropped_can_access_error += 1;
        deps.logger.warn(
          { err, subscription_id: sub.id },
          'banter-pattern-match: can_access threw; dropping match',
        );
        continue;
      }
      if (!accessOk) {
        internalCounters.dropped_can_access_denied += 1;
        continue;
      }

      // 4. Rate limits.
      const subOk = await deps.checkRateLimitSub(sub.id, sub.rate_limit_per_hour);
      if (!subOk) {
        internalCounters.dropped_rate_limit_sub += 1;
        continue;
      }
      const subscriberOk = await deps.checkRateLimitSubscriber(
        sub.subscriber_user_id,
        perSubscriberCap,
      );
      if (!subscriberOk) {
        internalCounters.dropped_rate_limit_subscriber += 1;
        continue;
      }

      // 5. Emit.
      const eventPayload: MatchedEventPayload = {
        message: {
          id: message.id,
          channel_id: message.channel_id,
          author_id: message.author_id,
          content,
        },
        match: {
          subscription_id: sub.id,
          subscriber_user_id: sub.subscriber_user_id,
          pattern_kind: sub.pattern_spec.kind,
          matched_text: outcome.matched_text,
          matched_at: matchedAt,
        },
        org: { id: sub.org_id },
      };
      await deps.publishMatched(eventPayload, sub.org_id);
      await deps.markMatched(sub.id);
      internalCounters.emitted += 1;
    } catch (err) {
      deps.logger.error(
        { err, subscription_id: sub.id },
        'banter-pattern-match: per-subscription processing failed',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Production wiring: Redis subscriber, db queries, api preflight, Bolt emit.
// ---------------------------------------------------------------------------

export async function startBanterPatternMatchConsumer(
  subscriberRedis: Redis,
  rateLimiterRedis: Redis,
  logger: Logger,
  opts: {
    apiInternalUrl: string;
    internalServiceSecret: string;
  },
): Promise<{ stop: () => Promise<void> }> {
  const deps = buildProductionDeps(rateLimiterRedis, logger, opts);

  subscriberRedis.on('message', (channel: string, raw: string) => {
    if (channel !== 'banter:events') return;
    let envelope: BanterEnvelope;
    try {
      envelope = JSON.parse(raw) as BanterEnvelope;
    } catch (err) {
      logger.warn({ err, raw }, 'banter-pattern-match: failed to parse envelope');
      return;
    }
    // Fire-and-forget; failures are logged inside the handler.
    handleIncomingMessage(envelope, deps).catch((err: unknown) => {
      logger.error({ err }, 'banter-pattern-match: unhandled handler error');
    });
  });

  await subscriberRedis.subscribe('banter:events');
  logger.info('banter-pattern-match: subscribed to banter:events');

  async function stop() {
    try {
      await subscriberRedis.unsubscribe('banter:events');
    } catch (err) {
      logger.warn({ err }, 'banter-pattern-match: unsubscribe failed');
    }
  }

  return { stop };
}

function buildProductionDeps(
  rateLimiterRedis: Redis,
  logger: Logger,
  opts: {
    apiInternalUrl: string;
    internalServiceSecret: string;
  },
): PatternMatchDeps {
  return {
    async listActiveSubscriptions(channelId: string) {
      const db = getDb();
      // Raw SQL - the worker doesn't import the banter-api Drizzle schema.
      const res = await db.execute(sql`
        SELECT id, org_id, subscriber_user_id, channel_id,
               pattern_spec, rate_limit_per_hour
          FROM banter_agent_subscriptions
         WHERE channel_id = ${channelId}
           AND disabled_at IS NULL
      `);
      const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<{
        id: string;
        org_id: string;
        subscriber_user_id: string;
        channel_id: string;
        pattern_spec: BanterPatternSpec;
        rate_limit_per_hour: number;
      }>;
      return rows;
    },

    async loadAgentPolicy(agentUserId: string) {
      const db = getDb();
      const res = await db.execute(sql`
        SELECT enabled, channel_subscriptions
          FROM agent_policies
         WHERE agent_user_id = ${agentUserId}
      `);
      const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<{
        enabled: boolean;
        channel_subscriptions: string[];
      }>;
      if (rows.length === 0) return null;
      return {
        enabled: rows[0]!.enabled === true,
        channel_subscriptions: Array.isArray(rows[0]!.channel_subscriptions)
          ? rows[0]!.channel_subscriptions
          : [],
      };
    },

    canAccessChannel: buildPatternMatchCanAccess(logger, opts),

    async checkRateLimitSub(subscriptionId: string, capPerHour: number) {
      const key = `banter:match:rate:${subscriptionId}:${hourBucket()}`;
      const n = await rateLimiterRedis.incr(key);
      if (n === 1) {
        await rateLimiterRedis.expire(key, RATE_LIMIT_EXPIRE_SECONDS);
      }
      return n <= capPerHour;
    },

    async checkRateLimitSubscriber(subscriberUserId: string, ceilingPerHour: number) {
      const key = `banter:match:ceiling:${subscriberUserId}:${hourBucket()}`;
      const n = await rateLimiterRedis.incr(key);
      if (n === 1) {
        await rateLimiterRedis.expire(key, RATE_LIMIT_EXPIRE_SECONDS);
      }
      return n <= ceilingPerHour;
    },

    async publishMatched(payload: MatchedEventPayload, orgId: string) {
      await publishBoltEvent(
        'message.matched',
        'banter',
        payload as unknown as Record<string, unknown>,
        orgId,
        payload.match.subscriber_user_id,
        'agent',
      );
    },

    async markMatched(subscriptionId: string) {
      const db = getDb();
      await db.execute(sql`
        UPDATE banter_agent_subscriptions
           SET match_count = match_count + 1,
               last_matched_at = NOW()
         WHERE id = ${subscriptionId}
      `);
    },

    logger,
  };
}

function hourBucket(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}T${String(now.getUTCHours()).padStart(2, '0')}`;
}

/**
 * The subscriber's channel access check: the api's internal visibility
 * preflight, POST /internal/visibility/can-access on the api's internal
 * URL with the service secret (the same route and header the Feed fan-in
 * uses). The public /v1/visibility/can_access needs a user session, which
 * the worker does not have, so calling it only ever failed and fell back
 * to a local membership query. The api is the one authority for
 * banter.channel visibility (guests, archived channels, active org).
 *
 * The subscription's org pins the check: a channel in any other org is
 * refused. A non-ok answer, an answer without `allowed: true`, and a
 * timeout (CAN_ACCESS_TIMEOUT_MS, logged) are refusals; any other network
 * error throws, which the handler counts and treats as a refusal too.
 * Exported for tests.
 */
export function buildPatternMatchCanAccess(
  logger: Logger,
  opts: { apiInternalUrl: string; internalServiceSecret: string },
): PatternMatchDeps['canAccessChannel'] {
  const base = opts.apiInternalUrl.replace(/\/+$/, '');
  return async (subscriberUserId, channelId, orgId) => {
    let res: Response;
    try {
      res = await fetch(`${base}/internal/visibility/can-access`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Secret': opts.internalServiceSecret,
        },
        body: JSON.stringify({
          asker_user_id: subscriberUserId,
          entity_type: 'banter.channel',
          entity_id: channelId,
          ...(orgId ? { org_id: orgId } : {}),
        }),
        // Same bound as the other internal calls; a slow api never stalls
        // the consumer.
        signal: AbortSignal.timeout(CAN_ACCESS_TIMEOUT_MS),
      });
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        logger.warn(
          { subscriberUserId, channelId, timeout_ms: CAN_ACCESS_TIMEOUT_MS },
          'banter-pattern-match: can_access preflight timed out; dropping',
        );
        return false;
      }
      throw err;
    }
    if (!res.ok) {
      logger.warn(
        { status: res.status, subscriberUserId, channelId },
        'banter-pattern-match: can_access preflight non-ok; dropping',
      );
      return false;
    }
    const body = (await res.json()) as { allowed?: boolean };
    return body?.allowed === true;
  };
}
