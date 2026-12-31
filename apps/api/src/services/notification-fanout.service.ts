/**
 * Notification Fan-Out Service
 *
 * Accepts a notification payload and a set of delivery channels, then
 * dispatches the notification to each channel independently. Failures
 * on one channel do not block delivery on the others.
 *
 * Supported channels:
 *   - email: Enqueues a BullMQ email job (worker picks it up)
 *   - banter_dm: Posts a DM to the target user via Banter API
 *   - brief_comment: (Placeholder) Would post a comment on a Brief doc
 *
 * This is the foundation for Cross_Product_Plan G6 (unified notification
 * dispatcher). Currently wired from task.assigned in the task service.
 */

import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { inArray } from 'drizzle-orm';
import { env } from '../env.js';
import { db } from '../db/index.js';
import { users } from '../db/schema/users.js';
import type { NotificationJobData } from '@bigbluebam/shared';

export type { NotificationJobData };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type NotificationChannel = 'email' | 'banter_dm' | 'brief_comment';

export interface NotificationPayload {
  /** The recipient user id. */
  recipient_user_id: string;
  /** The recipient email (required for email channel). */
  recipient_email?: string;
  /** Short subject / title. */
  subject: string;
  /** Longer body text (plain text or markdown). */
  body: string;
  /** Optional deep link URL. */
  url?: string;
  /** The org context. */
  org_id: string;
  /** Who triggered the notification. */
  actor_name?: string;
  /**
   * The user id of who triggered the notification. The Banter DM is sent
   * as this user (banter's /v1/internal/dm posts as a real org member, the
   * same way Bureau's leave-a-note does), so the banter_dm channel is
   * skipped when there is no actor.
   */
  actor_user_id?: string;
}

// ---------------------------------------------------------------------------
// Task assignment: which channels to use
// ---------------------------------------------------------------------------

export interface AssignmentNotificationFacts {
  /** The assignee's users.notification_prefs (the Settings Notifications tab). */
  assigneePrefs: Record<string, unknown> | null | undefined;
  /** users.kind of whoever made the assignment ('human' | 'agent' | 'service'). */
  actorKind: string | null | undefined;
  /** The assignment came from an import run (CSV, Trello, Jira, GitHub). */
  viaImport: boolean;
}

export interface AssignmentNotificationPlan {
  channels: NotificationChannel[];
  /**
   * Write the in-app (bell) notification row and the Banter Feed
   * "assigned to me" entry. False only when the assignee turned off
   * "Task assigned to me".
   */
  bell: boolean;
}

/**
 * Decide how to tell a user they were assigned a task.
 *
 *   - The "Task assigned to me" preference (notification_prefs.assigned,
 *     on unless set to false, as the Settings page reads it) turns off the
 *     email, the Banter DM, the bell row and the Banter Feed "assigned to
 *     me" entry together.
 *   - The Banter DM is sent as the actor, so it is skipped when the actor is
 *     an agent or a service account (a DM that looks like it came from a
 *     person would mislead) and for import runs (one DM per imported row).
 *     The email and the bell row still go out.
 */
export function planAssignmentNotification(facts: AssignmentNotificationFacts): AssignmentNotificationPlan {
  if (facts.assigneePrefs?.assigned === false) return { channels: [], bell: false };
  const channels: NotificationChannel[] = ['email'];
  const automated = facts.actorKind === 'agent' || facts.actorKind === 'service';
  if (!facts.viaImport && !automated) channels.push('banter_dm');
  return { channels, bell: true };
}

/** Load the assignee's notification prefs and the actor's kind (one query). */
export async function loadAssignmentNotificationFacts(
  assigneeId: string,
  actorId: string | null | undefined,
): Promise<Pick<AssignmentNotificationFacts, 'assigneePrefs' | 'actorKind'>> {
  const ids = actorId ? [assigneeId, actorId] : [assigneeId];
  const rows = await db
    .select({ id: users.id, kind: users.kind, notification_prefs: users.notification_prefs })
    .from(users)
    .where(inArray(users.id, ids))
    .limit(2);
  const list = Array.isArray(rows) ? rows : [];
  const assignee = list.find((r) => r.id === assigneeId);
  const actor = actorId ? list.find((r) => r.id === actorId) : undefined;
  return {
    assigneePrefs: (assignee?.notification_prefs as Record<string, unknown> | null | undefined) ?? null,
    actorKind: actor?.kind ?? null,
  };
}

/** Banter's /v1/internal/dm caps content at 4000 characters. */
const BANTER_DM_MAX_CONTENT = 4000;

export interface BanterDmRequest {
  url: string;
  headers: Record<string, string>;
  body: {
    org_id: string;
    from_user_id: string;
    to_user_id: string;
    content: string;
    source: string;
    notify: boolean;
  };
}

/**
 * Build the request for banter-api's POST /v1/internal/dm, or return the
 * reason it can't be sent. Banter authenticates the call with the
 * X-Internal-Secret header against INTERNAL_SERVICE_SECRET.
 */
export function buildBanterDmRequest(
  payload: NotificationPayload,
): BanterDmRequest | { skip: string } {
  const secret = env.INTERNAL_SERVICE_SECRET;
  if (!secret) return { skip: 'INTERNAL_SERVICE_SECRET is not configured' };
  if (!payload.actor_user_id) return { skip: 'No actor to send the DM as' };
  if (payload.actor_user_id === payload.recipient_user_id) {
    return { skip: 'Actor and recipient are the same user' };
  }

  const banterBaseUrl = process.env.BANTER_API_URL ?? 'http://banter-api:4002';
  const content = `**${payload.subject}**\n\n${payload.body}${payload.url ? `\n\n[View](${payload.url})` : ''}`;
  return {
    url: `${banterBaseUrl}/v1/internal/dm`,
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Secret': secret,
    },
    body: {
      org_id: payload.org_id,
      from_user_id: payload.actor_user_id,
      to_user_id: payload.recipient_user_id,
      content: content.slice(0, BANTER_DM_MAX_CONTENT),
      source: 'bam-notification',
      // Bam writes its own bell row for the assignment (enqueueNotification),
      // so banter must not add a second 'dm' one.
      notify: false,
    },
  };
}

export interface FanoutResult {
  channel: NotificationChannel;
  status: 'sent' | 'skipped' | 'error';
  error?: string;
}

// ---------------------------------------------------------------------------
// BullMQ email queue (producer side)
// ---------------------------------------------------------------------------

let _emailQueue: Queue | null = null;

function getEmailQueue(): Queue {
  if (!_emailQueue) {
    const connection = new IORedis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
    });
    _emailQueue = new Queue('email', { connection });
  }
  return _emailQueue;
}

let _notificationsQueue: Queue | null = null;

function getNotificationsQueue(): Queue {
  if (!_notificationsQueue) {
    const connection = new IORedis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
    });
    _notificationsQueue = new Queue('notifications', { connection });
  }
  return _notificationsQueue;
}

// ---------------------------------------------------------------------------
// Channel dispatchers
// ---------------------------------------------------------------------------

async function dispatchEmail(payload: NotificationPayload): Promise<FanoutResult> {
  if (!payload.recipient_email) {
    return { channel: 'email', status: 'skipped', error: 'No recipient email' };
  }

  try {
    await getEmailQueue().add(
      `notify-${payload.recipient_user_id}-${Date.now()}`,
      {
        to: payload.recipient_email,
        subject: payload.subject,
        body: payload.body,
        url: payload.url,
        org_id: payload.org_id,
        type: 'notification',
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );
    return { channel: 'email', status: 'sent' };
  } catch (err) {
    return {
      channel: 'email',
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function dispatchBanterDm(payload: NotificationPayload): Promise<FanoutResult> {
  const request = buildBanterDmRequest(payload);
  if ('skip' in request) {
    return { channel: 'banter_dm', status: 'skipped', error: request.skip };
  }
  try {
    // Internal HTTP call to banter-api. In production this resolves to
    // the compose service name. Falls back gracefully if banter-api is
    // not reachable (fire-and-forget pattern).
    const res = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return {
        channel: 'banter_dm',
        status: 'error',
        error: `Banter API returned ${res.status}`,
      };
    }

    return { channel: 'banter_dm', status: 'sent' };
  } catch (err) {
    return {
      channel: 'banter_dm',
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function dispatchBriefComment(_payload: NotificationPayload): Promise<FanoutResult> {
  // Placeholder: Brief comment notifications will be wired when
  // brief-api exposes an internal comment creation endpoint.
  return { channel: 'brief_comment', status: 'skipped', error: 'Not yet implemented' };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const DISPATCHERS: Record<NotificationChannel, (p: NotificationPayload) => Promise<FanoutResult>> = {
  email: dispatchEmail,
  banter_dm: dispatchBanterDm,
  brief_comment: dispatchBriefComment,
};

/**
 * Fan out a notification to multiple delivery channels.
 *
 * Each channel is dispatched independently. A failure on one channel
 * does not prevent delivery on the others.
 *
 * @returns Array of per-channel results for observability.
 */
export async function fanoutNotification(
  payload: NotificationPayload,
  channels: NotificationChannel[],
): Promise<FanoutResult[]> {
  const results = await Promise.allSettled(
    channels.map((ch) => {
      const dispatcher = DISPATCHERS[ch];
      if (!dispatcher) {
        return Promise.resolve({
          channel: ch,
          status: 'skipped' as const,
          error: `Unknown channel: ${ch}`,
        });
      }
      return dispatcher(payload);
    }),
  );

  return results.map((r) =>
    r.status === 'fulfilled'
      ? r.value
      : { channel: 'email' as NotificationChannel, status: 'error' as const, error: String(r.reason) },
  );
}

/**
 * Enqueue a persistent notification into the `notifications` BullMQ queue.
 * The worker picks this up and inserts a row into the `notifications` table,
 * which is what `list_my_notifications` reads.
 */
export async function enqueueNotification(data: NotificationJobData): Promise<void> {
  await getNotificationsQueue().add(
    `notif-${data.user_id}-${Date.now()}`,
    data,
    {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    },
  );
}
