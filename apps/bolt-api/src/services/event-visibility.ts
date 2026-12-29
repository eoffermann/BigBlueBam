/**
 * Event visibility for Bolt fan-out.
 *
 * Every event ingested by bolt-api is handed to two kinds of consumer that
 * act for a particular user: automations (which run, and record the event,
 * on behalf of their owner and the person their actions run as) and agent
 * runner webhooks (which receive the event on behalf of the runner's
 * service account). Both must only receive events whose subject that user
 * may read. This module is the one place that decides it, for both.
 *
 * How it decides:
 *   1. extractEventSubjects() reads the entity ids an event is about from
 *      its payload (task, project, channel, message, ticket, deal, ...),
 *      using a per-source table of payload paths.
 *   2. The checker asks the api's internal visibility preflight
 *      (POST /internal/visibility/can-access, the same rules the agent
 *      can_access tool and Banter pattern subscriptions use) whether the
 *      user may act in the event's org at all (entity_type 'org': a member,
 *      and for a service account one whose creator is still a member or
 *      above) and can see every one of those subjects. Any denial, error or
 *      timeout means "do not deliver" (fail closed).
 *
 * Banter events are always about a channel; one that names no channel or
 * message is never delivered. Banter channel access follows the preflight:
 * public channels are readable by org members, private channels and DMs
 * only by their members.
 *
 * Events about a deleted entity (e.g. bam task.deleted) cannot be checked
 * against that entity any more, so they are checked against its parents
 * (the task's project) instead.
 */

import type { FastifyBaseLogger } from 'fastify';
import { env } from '../env.js';

export interface EventSubject {
  type: string;
  id: string;
}

export interface ExtractedSubjects {
  subjects: EventSubject[];
  /**
   * False when the event's source always concerns a subject (Banter) but
   * none could be read from the payload. Such an event is not delivered.
   */
  complete: boolean;
  /**
   * For events about particular people (PARTICIPANT_EVENTS), the user ids
   * they concern. Such an event goes only to those users and to org
   * admins. Null for every other event.
   */
  participants: string[] | null;
}

export interface VisibilityEventInput {
  source: string;
  eventType: string;
  payload: Record<string, unknown>;
  projectId?: string | null;
}

interface SubjectPath {
  /** Dotted path into the payload. */
  path: string;
  /** Visibility entity type understood by the api preflight. */
  type: string;
  /** The noun the id belongs to, used to skip a deleted entity itself. */
  noun: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Payload paths per source. Shapes follow apps/bolt-api/src/services/
// event-catalog.ts. Sources not listed here (schedule, platform) carry no
// entity with its own visibility beyond org membership; platform events
// about particular people are handled by PARTICIPANT_EVENTS below.
const SUBJECT_PATHS: Record<string, SubjectPath[]> = {
  bam: [
    { path: 'task.id', type: 'bam.task', noun: 'task' },
    { path: 'task_id', type: 'bam.task', noun: 'task' },
    { path: 'sprint.id', type: 'bam.sprint', noun: 'sprint' },
    { path: 'project.id', type: 'bam.project', noun: 'project' },
    { path: 'project_id', type: 'bam.project', noun: 'project' },
    { path: 'task.project_id', type: 'bam.project', noun: 'project' },
    { path: 'sprint.project_id', type: 'bam.project', noun: 'project' },
    { path: 'epic.project_id', type: 'bam.project', noun: 'project' },
  ],
  banter: [
    { path: 'channel.id', type: 'banter.channel', noun: 'channel' },
    { path: 'channel_id', type: 'banter.channel', noun: 'channel' },
    { path: 'message.channel_id', type: 'banter.channel', noun: 'channel' },
    { path: 'message.id', type: 'banter.message', noun: 'message' },
    { path: 'message_id', type: 'banter.message', noun: 'message' },
  ],
  beacon: [
    { path: 'beacon.id', type: 'beacon.entry', noun: 'beacon' },
    { path: 'entry.id', type: 'beacon.entry', noun: 'entry' },
  ],
  brief: [
    { path: 'document.id', type: 'brief.document', noun: 'document' },
    { path: 'document_id', type: 'brief.document', noun: 'document' },
  ],
  helpdesk: [
    { path: 'ticket.id', type: 'helpdesk.ticket', noun: 'ticket' },
    { path: 'ticket_id', type: 'helpdesk.ticket', noun: 'ticket' },
  ],
  bond: [
    { path: 'deal.id', type: 'bond.deal', noun: 'deal' },
    { path: 'deal_id', type: 'bond.deal', noun: 'deal' },
    { path: 'activity.deal_id', type: 'bond.deal', noun: 'deal' },
    { path: 'contact.id', type: 'bond.contact', noun: 'contact' },
    { path: 'activity.contact_id', type: 'bond.contact', noun: 'contact' },
    { path: 'company.id', type: 'bond.company', noun: 'company' },
    { path: 'activity.company_id', type: 'bond.company', noun: 'company' },
  ],
  board: [{ path: 'board.id', type: 'board.board', noun: 'board' }],
  bearing: [
    { path: 'goal.id', type: 'bearing.goal', noun: 'goal' },
    { path: 'kr.id', type: 'bearing.kr', noun: 'kr' },
    { path: 'key_result.id', type: 'bearing.kr', noun: 'key_result' },
  ],
  bill: [
    { path: 'invoice.id', type: 'bill.invoice', noun: 'invoice' },
    { path: 'invoice_id', type: 'bill.invoice', noun: 'invoice' },
  ],
  book: [{ path: 'event.id', type: 'book.event', noun: 'event' }],
  blank: [
    { path: 'form.id', type: 'blank.form', noun: 'form' },
    { path: 'form_id', type: 'blank.form', noun: 'form' },
  ],
  blueprint: [{ path: 'diagram.id', type: 'blueprint.diagram', noun: 'diagram' }],
  // Engagement events name the recipient contact (Bond limits contacts for
  // members to the ones they own).
  blast: [{ path: 'contact.id', type: 'bond.contact', noun: 'contact' }],
};

/**
 * Events about particular people, keyed `source:event_type`, with the
 * payload paths of the user ids they concern. They go only to those users
 * and to org admins and owners: a proposal or approval request is scoped to
 * its approver and its author (as GET /v1/proposals is), and an agent
 * webhook health event describes one runner. An empty list means org
 * admins only.
 */
const PARTICIPANT_EVENTS: Record<string, string[]> = {
  'platform:approval.requested': ['approver.id', 'requester.id'],
  'platform:proposal.created': ['proposal.approver_id', 'proposal.actor_id'],
  'platform:proposal.decided': ['proposal.approver_id', 'proposal.actor_id'],
  'platform:agent.webhook.disabled': ['runner.agent_user_id'],
  'platform:agent.webhook.dead_lettered': [],
};

/** Sources whose every event concerns a subject; no subject means no delivery. */
const SOURCES_REQUIRING_SUBJECT: ReadonlySet<string> = new Set(['banter']);

// Paths that may carry the Bam project an event belongs to, in order.
const PROJECT_ID_PATHS = [
  'project.id',
  'project_id',
  'task.project_id',
  'sprint.project_id',
  'epic.project_id',
  'document.project_id',
  'board.project_id',
  'goal.project_id',
  'invoice.project_id',
  'channel.project_id',
];

function readPath(payload: unknown, path: string): unknown {
  let cur: unknown = payload;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function asUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_REGEX.test(value) ? value : null;
}

/** The noun of a `<noun>.deleted` event type, else null. */
function deletedNoun(eventType: string): string | null {
  if (!eventType.endsWith('.deleted')) return null;
  return eventType.slice(0, -'.deleted'.length) || null;
}

/** Read the entities an event is about from its payload. */
export function extractEventSubjects(event: VisibilityEventInput): ExtractedSubjects {
  const paths = SUBJECT_PATHS[event.source] ?? [];
  const skipNoun = deletedNoun(event.eventType);
  const seen = new Set<string>();
  const subjects: EventSubject[] = [];

  const add = (type: string, id: string) => {
    const key = `${type}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    subjects.push({ type, id });
  };

  for (const p of paths) {
    if (skipNoun && p.noun === skipNoun) continue;
    const id = asUuid(readPath(event.payload, p.path));
    if (id) add(p.type, id);
  }

  // The ingest envelope's project_id is a Bam project.
  if (event.source === 'bam') {
    const projectId = asUuid(event.projectId);
    if (projectId) add('bam.project', projectId);
  }

  const complete = !(SOURCES_REQUIRING_SUBJECT.has(event.source) && subjects.length === 0);

  const participantPaths = PARTICIPANT_EVENTS[`${event.source}:${event.eventType}`];
  const participants = participantPaths
    ? [
        ...new Set(
          participantPaths
            .map((p) => asUuid(readPath(event.payload, p)))
            .filter((id): id is string => id !== null),
        ),
      ]
    : null;

  return { subjects, complete, participants };
}

/** The Bam project an event belongs to, when it names one. */
export function eventProjectId(event: VisibilityEventInput): string | null {
  const fromEnvelope = asUuid(event.projectId);
  if (fromEnvelope) return fromEnvelope;
  for (const path of PROJECT_ID_PATHS) {
    const id = asUuid(readPath(event.payload, path));
    if (id) return id;
  }
  return null;
}

/**
 * Whether an automation scoped to `automationProjectId` applies to an event
 * in `projectId`. Unscoped automations apply to every event; a scoped one
 * does not apply to an event that names a different project.
 */
export function projectScopeMatches(
  automationProjectId: string | null | undefined,
  projectId: string | null,
): boolean {
  if (!automationProjectId) return true;
  if (!projectId) return true;
  return automationProjectId === projectId;
}

export interface EventVisibilityChecker {
  /**
   * True only when `userId` may act in the event's org and read every
   * subject of the event.
   */
  userCanSeeEvent(userId: string): Promise<boolean>;
  /**
   * Run the checks for several users ahead of time, a few at a time, so a
   * loop over automations or runners afterwards reads cached answers
   * instead of waiting on one preflight after another.
   */
  prewarm(userIds: Iterable<string>): Promise<void>;
}

export interface CreateCheckerOptions {
  orgId: string;
  event: VisibilityEventInput;
  logger: FastifyBaseLogger;
  fetchImpl?: typeof fetch;
  apiInternalUrl?: string;
  internalSecret?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
/** How many users prewarm checks at once. */
const PREWARM_CONCURRENCY = 4;

/**
 * Build a checker for one ingested event. Results are cached per user and
 * subject for the life of the checker, so automations and runners sharing
 * an owner cost one preflight call per subject.
 */
export function createEventVisibilityChecker(opts: CreateCheckerOptions): EventVisibilityChecker {
  const extracted = extractEventSubjects(opts.event);
  const doFetch = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.apiInternalUrl ?? env.BBB_API_INTERNAL_URL).replace(/\/+$/, '');
  const secret = opts.internalSecret ?? env.INTERNAL_SERVICE_SECRET;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = new Map<string, Promise<boolean>>();

  async function askPreflight(userId: string, subject: EventSubject): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (secret) headers['X-Internal-Secret'] = secret;
      const res = await doFetch(`${baseUrl}/internal/visibility/can-access`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          asker_user_id: userId,
          entity_type: subject.type,
          entity_id: subject.id,
          org_id: opts.orgId,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        opts.logger.warn(
          { status: res.status, entity_type: subject.type },
          'event-visibility: preflight returned an error; not delivering',
        );
        return false;
      }
      const body = (await res.json()) as { allowed?: unknown };
      return body?.allowed === true;
    } catch (err) {
      opts.logger.warn(
        { err, entity_type: subject.type },
        'event-visibility: preflight failed; not delivering',
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function canSeeSubject(userId: string, subject: EventSubject): Promise<boolean> {
    const key = `${userId}|${subject.type}|${subject.id}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = askPreflight(userId, subject);
      cache.set(key, pending);
    }
    return pending;
  }

  // Every user is first checked against the org itself: a member of it (or
  // a SuperUser) and, for a service account, one whose creator is still a
  // member or above there. This also covers events that name no subject.
  const orgSubject: EventSubject = { type: 'org', id: opts.orgId };
  // Events about particular people: anyone else must be an org admin.
  const orgAdminSubject: EventSubject = { type: 'org.admin', id: opts.orgId };

  async function userCanSeeEvent(userId: string): Promise<boolean> {
    if (!extracted.complete) return false;
    const required = [orgSubject, ...extracted.subjects];
    if (extracted.participants !== null && !extracted.participants.includes(userId)) {
      required.push(orgAdminSubject);
    }
    const results = await Promise.all(required.map((subject) => canSeeSubject(userId, subject)));
    return results.every(Boolean);
  }

  return {
    userCanSeeEvent,
    async prewarm(userIds: Iterable<string>): Promise<void> {
      if (!extracted.complete) return;
      const queue = [...new Set(userIds)];
      const workers = Array.from({ length: Math.min(PREWARM_CONCURRENCY, queue.length) }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          await userCanSeeEvent(next);
        }
      });
      await Promise.all(workers);
    },
  };
}
