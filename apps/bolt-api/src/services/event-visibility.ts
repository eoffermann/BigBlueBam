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
 *      its payload (task, project, channel, message, ticket, deal, booking,
 *      dashboard, ...), using a per-source table of payload paths
 *      (SUBJECT_PATHS).
 *   2. The checker asks the api's internal visibility preflight
 *      (POST /internal/visibility/can-access, the same rules the agent
 *      can_access tool and Banter pattern subscriptions use) whether the
 *      user may act in the event's org at all (entity_type 'org': a member,
 *      and for a service account one whose creator is still a member or
 *      above) and can see every one of those subjects. Any denial, error or
 *      timeout means "do not deliver" (fail closed).
 *
 * Default deny. An event is delivered on org membership alone only when it
 * is listed in ORG_LEVEL_EVENTS (with the reason it names nothing a member
 * could not already see) or in PARTICIPANT_EVENTS. Any other event that
 * yields no subject is not delivered. Every entity id the catalog
 * (event-catalog.ts) lists in an event's payload must be either a subject
 * path here or a covered id (COVERED_IDS, people, the org) with a reason;
 * an event whose catalog shape names an id that is neither is not delivered
 * either. test/event-subject-coverage.test.ts holds the catalog to this, so
 * a new catalog event or field fails CI until it is mapped.
 *
 * Banter channel access follows the preflight: public channels are
 * readable by org members, private channels and DMs only by their members.
 *
 * Events about a deleted entity (e.g. bam task.deleted) cannot be checked
 * against that entity any more, so they are checked against its parents
 * (the task's project) instead.
 */

import type { FastifyBaseLogger } from 'fastify';
import { env } from '../env.js';
import { getEventDefinition, type EventDefinition } from './event-catalog.js';

export interface EventSubject {
  type: string;
  id: string;
}

export interface ExtractedSubjects {
  subjects: EventSubject[];
  /**
   * False when the event may not be delivered to anyone: it is neither
   * org-level nor about particular people and names no subject, or its
   * catalog shape names an entity id with no mapping.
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

export interface SubjectPath {
  /** Dotted path into the payload. */
  path: string;
  /** Visibility entity type understood by the api preflight. */
  type: string;
  /** The noun the id belongs to, used to skip a deleted entity itself. */
  noun: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Payload paths per source. Shapes follow apps/bolt-api/src/services/
// event-catalog.ts and the emitters. Every id here is checked with the api
// preflight for each user an event would reach.
export const SUBJECT_PATHS: Readonly<Record<string, readonly SubjectPath[]>> = {
  bam: [
    { path: 'task.id', type: 'bam.task', noun: 'task' },
    { path: 'task_id', type: 'bam.task', noun: 'task' },
    { path: 'comment.task_id', type: 'bam.task', noun: 'task' },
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
    // document.promoted: the Beacon entry the document became.
    { path: 'beacon_id', type: 'beacon.entry', noun: 'beacon' },
  ],
  helpdesk: [
    { path: 'ticket.id', type: 'helpdesk.ticket', noun: 'ticket' },
    { path: 'ticket_id', type: 'helpdesk.ticket', noun: 'ticket' },
    // user.upserted: a customer account, readable by helpdesk agents only.
    { path: 'helpdesk_user.id', type: 'helpdesk.user', noun: 'helpdesk_user' },
  ],
  schedule: [
    // cron.fired: the automation whose schedule fired.
    { path: 'automation_id', type: 'bolt.rule', noun: 'automation' },
    { path: 'automation.id', type: 'bolt.rule', noun: 'automation' },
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
    // noun 'kr': kr.deleted names the deleted key result here too.
    { path: 'key_result.id', type: 'bearing.kr', noun: 'kr' },
  ],
  bill: [
    { path: 'invoice.id', type: 'bill.invoice', noun: 'invoice' },
    { path: 'invoice_id', type: 'bill.invoice', noun: 'invoice' },
  ],
  book: [
    { path: 'event.id', type: 'book.event', noun: 'event' },
    // booking.created: a public booking is a Book event on the booking-page
    // owner's calendar (booking.id === booking.event_id === book_events.id),
    // so the Book event rule decides who sees it, as GET /events/:id does.
    { path: 'booking.id', type: 'book.event', noun: 'booking' },
    { path: 'booking.event_id', type: 'book.event', noun: 'booking' },
  ],
  blank: [
    { path: 'form.id', type: 'blank.form', noun: 'form' },
    { path: 'form_id', type: 'blank.form', noun: 'form' },
    { path: 'submission.form_id', type: 'blank.form', noun: 'form' },
  ],
  bench: [
    // report.delivered: Bench gates a scheduled report by its dashboard.
    { path: 'dashboard_id', type: 'bench.dashboard', noun: 'dashboard' },
  ],
  blueprint: [
    { path: 'diagram.id', type: 'blueprint.diagram', noun: 'diagram' },
    // diagram.promoted_to_tasks: the Bam project the tasks were created in.
    { path: 'project_id', type: 'bam.project', noun: 'project' },
  ],
  // Engagement events name the recipient contact (Bond limits contacts for
  // members to the ones they own).
  blast: [{ path: 'contact.id', type: 'bond.contact', noun: 'contact' }],
  bureau: [
    // room.booked: the Book event on the org's Bureau calendar.
    { path: 'book_event_id', type: 'book.event', noun: 'book_event' },
  ],
  blip: [
    { path: 'tracked_app_id', type: 'blip.tracked_app', noun: 'tracked_app' },
    { path: 'bin_asset_id', type: 'bin.asset', noun: 'bin_asset' },
  ],
};

// Reasons shared by many covered ids.
const PERSON_REASON =
  'a user id (who acted, owns or is assigned); user ids are org directory data every member sees';
const ORG_REASON = "the event's own org, which every user is checked against first";
const PARTICIPANTS_REASON = 'the event goes only to the people it names and to org admins (PARTICIPANT_EVENTS)';

/** `<noun>.id` paths whose noun is a person (a Bam user). */
const PERSON_NOUNS: ReadonlySet<string> = new Set([
  'actor',
  'assignee',
  'reporter',
  'previous_assignee',
  'mentioned_user',
  'owner',
  'approver',
  'requester',
  'user',
  'visitor',
  'summoner',
  'organizer',
  'watcher',
  'host',
]);

/** Last path segments that hold a person's (a Bam user's) id. */
const PERSON_ID_FIELDS: ReadonlySet<string> = new Set([
  'actor_id',
  'assignee_id',
  'reporter_id',
  'author_id',
  'owner_id',
  'organizer_id',
  'host_id',
  'user_id',
  'subscriber_user_id',
  'approver_id',
  'agent_user_id',
]);

/**
 * Entity ids in event payloads that need no check of their own, per source,
 * with the reason. Most are parts or attributes of a subject that is
 * checked (a task's phase, a diagram's node), so whoever may read the
 * subject may read them.
 */
export const COVERED_IDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  bam: {
    'task.human_id': 'the human-readable key of the task, not a separate entity',
    'task.external_id': "the task's key in an external system, not a separate entity",
    'task.phase_id': "part of the task's project; the task and project checks cover it",
    'task.state_id': "part of the task's project; the task and project checks cover it",
    'task.sprint_id': "part of the task's project; the task and project checks cover it",
    'task.epic_id': "part of the task's project; the task and project checks cover it",
    'task.parent_task_id': "the parent task, in the same project; the project check covers it",
    'task.label_ids': "labels of the task's project; the project check covers them",
    'phase.id': "part of the task's project; the project check covers it",
    'epic.id': "an epic of the project; the project check covers it",
    from_phase_id: "part of the task's project; the project check covers it",
    to_phase_id: "part of the task's project; the project check covers it",
    'comment.id': 'a comment on the task; the task check covers it',
  },
  banter: {
    'message.thread_parent_id': 'a message in the same channel; the channel check covers it',
    scheduled_message_id: 'a scheduled post to the channel; the channel check covers it',
    'match.subscription_id': "the pattern subscription that matched; the message's channel check covers it",
  },
  beacon: {
    'beacon.project_id': "the entry's project, which the Beacon entry rule applies",
    'verification.id': 'part of the Beacon entry; the entry check covers it',
    'attachment.id': 'part of the Beacon entry; the entry check covers it',
    'comment.id': 'part of the Beacon entry; the entry check covers it',
    'comment.parent_id': 'part of the Beacon entry; the entry check covers it',
  },
  brief: {
    'document.project_id': "the document's project, which the Brief document rule applies",
    'document.folder_id': "the document's folder; the document check covers it",
    'document.template_id': 'the template the document was made from; the document check covers it',
    'project.id': "the document's project, which the Brief document rule applies",
    'folder.id': "the document's folder; the document check covers it",
  },
  helpdesk: {
    'message.id': 'a message on the ticket; the ticket check covers it',
  },
  schedule: {
    schedule_id: "the automation's schedule; the automation check covers it",
  },
  bond: {
    'deal.pipeline_id': 'a pipeline: org-wide Bond configuration',
    'deal.stage_id': 'a pipeline stage: org-wide Bond configuration',
    previous_stage_id: 'a pipeline stage: org-wide Bond configuration',
    new_stage_id: 'a pipeline stage: org-wide Bond configuration',
    stage_id: 'a pipeline stage: org-wide Bond configuration',
    'deal.company_id': "the deal's company; Bond shows it on any deal it shows (GET /deals/:id)",
    'deal.contact_id': "the deal's contact; Bond shows it on any deal it shows (GET /deals/:id)",
    'contact.company_id': 'the contact\'s company; Bond companies are org-wide',
    'activity.id': "the activity; its deal, contact and company checks cover it",
  },
  blast: {
    'campaign.id': 'a campaign: Blast shows every campaign in the org to anyone whose role reads Blast',
    'campaign.template_id': 'a template: org-wide Blast configuration',
    'campaign.segment_id': 'a segment: org-wide Blast configuration',
    'engagement.id': "the engagement; its recipient contact check covers it",
  },
  board: {
    'board.project_id': "the board's project, which the Board rule applies",
    'board.template_id': 'the template the board was made from; the board check covers it',
    'board.task_ids': "ids of the tasks the board's items became; only their ids are in the payload",
  },
  bearing: {
    'goal.period_id': 'a period: Bearing periods are org-wide (GET /periods lists every period in the org)',
    'period.id': 'a period: Bearing periods are org-wide (GET /periods lists every period in the org)',
    'goal.project_id': 'the project the goal is filed under; only its id is in the payload',
    'key_result.goal_id': "the key result's goal; the goal check covers it",
    'kr.linked_entity_id': 'the item the key result is linked to; only its type and id are in the payload',
  },
  bill: {
    'invoice.customer_id': 'who the invoice is for; Bill shows it on any invoice it shows',
    'invoice.company_id': 'who the invoice is for; Bill shows it on any invoice it shows',
    'invoice.project_id': 'what the invoice came from; Bill shows it on any invoice it shows',
    'invoice.deal_id': 'what the invoice came from; Bill shows it on any invoice it shows',
    'payment.id': 'a payment on the invoice; the invoice check covers it',
    'payment.invoice_id': 'the invoice the payment is on; the invoice check covers it',
    'schedule.id': 'the recurring schedule that generated the invoice; the invoice check covers it',
  },
  book: {
    'event.calendar_id': "the event's calendar, which the Book event rule applies",
    'booking.booking_page_id': "the booking page; the booking's Book event check covers it",
    'booking_page.id': "the booking page; the booking's Book event check covers it",
    'connection.id': PARTICIPANTS_REASON,
    'connection.calendar_id': PARTICIPANTS_REASON,
  },
  blank: {
    'submission.id': 'a submission to the form; the form check covers it',
    submission_id: 'a submission to the form; the form check covers it',
  },
  bench: {
    report_id: 'a scheduled report of the dashboard; Bench gates reports by their dashboard',
  },
  blueprint: {
    'node.id': 'part of the diagram; the diagram check covers it',
    'edge.id': 'part of the diagram; the diagram check covers it',
    cascaded_edge_ids: 'part of the diagram; the diagram check covers it',
  },
  bureau: {
    'room.id': 'a Bureau room: floors and their live presence are shown to every member of the org',
    'room.floor_id': 'a Bureau floor: floors and their live presence are shown to every member of the org',
    'booking.id': 'the room booking; its Book event check covers it',
    'knock.id': PARTICIPANTS_REASON,
    'summon.id': PARTICIPANTS_REASON,
    from_room_id: PARTICIPANTS_REASON,
  },
  blip: {
    'key.id': 'an ingest key of the tracked app; the tracked app check covers it',
    'key.key_id': 'an ingest key of the tracked app; the tracked app check covers it',
    watch_id: 'a watch on the tracked app (org-scoped configuration); the tracked app check covers it',
    job_id: 'a timelapse job of the tracked app; the tracked app check covers it',
    'entry.session_id': 'a session id inside a log entry of the tracked app, not an entity',
  },
  platform: {
    approval_id: PARTICIPANTS_REASON,
    subject_id: PARTICIPANTS_REASON,
    'proposal.id': PARTICIPANTS_REASON,
    'proposal.subject_id': PARTICIPANTS_REASON,
    'runner.id': PARTICIPANTS_REASON,
    'delivery.id': PARTICIPANTS_REASON,
    'delivery.runner_id': PARTICIPANTS_REASON,
    'delivery.event_id': PARTICIPANTS_REASON,
    'drift.event_id': 'the id of the ingested event that did not match the catalog, not an entity',
  },
};

/**
 * Events delivered on org membership alone, keyed `source:event_type`, with
 * the reason: they name no entity, or only entities every member of the org
 * may already see. Every other event must name a subject.
 */
export const ORG_LEVEL_EVENTS: Readonly<Record<string, string>> = {
  'brief:document.cleanup_completed':
    'a retention sweep summary: counts of purged documents, versions and vectors, naming none of them',
  'blast:campaign.created':
    'Blast campaigns have no per-campaign visibility: every member whose role reads Blast sees every campaign in the org',
  'blast:campaign.sent':
    'Blast campaigns have no per-campaign visibility: every member whose role reads Blast sees every campaign in the org',
  'blast:campaign.completed':
    'Blast campaigns have no per-campaign visibility: every member whose role reads Blast sees every campaign in the org',
  'bearing:period.activated': 'Bearing periods are org-wide: GET /periods lists every period in the org',
  'bearing:period.completed': 'Bearing periods are org-wide: GET /periods lists every period in the org',
  'bearing:period.archived': 'Bearing periods are org-wide: GET /periods lists every period in the org',
  // A deleted entity cannot be checked any more (see extractEventSubjects).
  'bearing:goal.deleted':
    'the goal is gone and cannot be checked; Bearing goals have no per-goal visibility (any member whose role reads Bearing sees every goal) and its period is org-wide',
  'bureau:user.entered_room':
    'Bureau presence is org-wide: every member on a floor sees who is in which room',
  'bureau:user.left_room':
    'Bureau presence is org-wide: every member on a floor sees who is in which room',
  'bureau:status.changed': 'Bureau presence is org-wide: every member on a floor sees each person\'s status',
  'bureau:room.locked': 'Bureau presence is org-wide: every member on a floor sees each room\'s door state',
  'platform:catalog.drift_detected':
    'describes the event catalog itself (an unknown source and event type), not an entity',
};

/**
 * Events about particular people, keyed `source:event_type`, with the
 * payload paths of the user ids they concern. They go only to those users
 * and to org admins and owners: a proposal or approval request is scoped to
 * its approver and its author (as GET /v1/proposals is), an agent webhook
 * health event describes one runner, a calendar sync concerns the one user
 * whose connection it is, a knock its visitor and the room's owner, and a
 * summon its summoner. An empty list means org admins only.
 */
export const PARTICIPANT_EVENTS: Readonly<Record<string, readonly string[]>> = {
  'platform:approval.requested': ['approver.id', 'requester.id'],
  'platform:proposal.created': ['proposal.approver_id', 'proposal.actor_id'],
  'platform:proposal.decided': ['proposal.approver_id', 'proposal.actor_id'],
  'platform:agent.webhook.disabled': ['runner.agent_user_id'],
  'platform:agent.webhook.dead_lettered': [],
  'book:connection.synced': ['connection.user_id'],
  'bureau:knock.requested': ['visitor.id', 'owner.id'],
  'bureau:knock.resolved': ['visitor.id', 'owner.id'],
  'bureau:summon.issued': ['summoner.id'],
};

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

/**
 * Whether a payload field names an entity id: a field ending in `_id` (or
 * `_ids`), or an `id` inside a nested object.
 */
export function isEntityIdField(name: string): boolean {
  const parts = name.split('.');
  const last = parts[parts.length - 1] ?? '';
  return last.endsWith('_id') || last.endsWith('_ids') || (last === 'id' && parts.length > 1);
}

export type IdFieldClass =
  | { kind: 'subject'; type: string }
  | { kind: 'covered'; reason: string }
  | { kind: 'unmapped' };

/** How the visibility check treats one payload id field of `source`. */
export function classifyIdField(source: string, path: string): IdFieldClass {
  const subject = SUBJECT_PATHS[source]?.find((p) => p.path === path);
  if (subject) return { kind: 'subject', type: subject.type };
  const covered = COVERED_IDS[source]?.[path];
  if (covered) return { kind: 'covered', reason: covered };
  const parts = path.split('.');
  const last = parts[parts.length - 1] ?? '';
  if (path === 'org.id' || last === 'org_id' || last === 'organization_id') {
    return { kind: 'covered', reason: ORG_REASON };
  }
  if (PERSON_ID_FIELDS.has(last)) return { kind: 'covered', reason: PERSON_REASON };
  if (last === 'id' && parts.length === 2 && PERSON_NOUNS.has(parts[0] ?? '')) {
    return { kind: 'covered', reason: PERSON_REASON };
  }
  return { kind: 'unmapped' };
}

/**
 * The subject fields of a catalog event that are checked at runtime: its
 * subject paths, less the deleted entity itself on a `<noun>.deleted` event.
 */
export function checkedSubjectFields(def: EventDefinition): string[] {
  const skipNoun = deletedNoun(def.event_type);
  const paths = SUBJECT_PATHS[def.source] ?? [];
  return def.payload_schema
    .map((f) => f.name)
    .filter((name) => paths.some((p) => p.path === name && p.noun !== skipNoun));
}

/** The entity id fields of a catalog event that have no mapping at all. */
export function unmappedIdFields(def: EventDefinition): string[] {
  return def.payload_schema
    .map((f) => f.name)
    .filter((name) => isEntityIdField(name) && classifyIdField(def.source, name).kind === 'unmapped');
}

function readPath(payload: unknown, path: string): unknown {
  let cur: unknown = payload;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * A top-level key spelled as the whole dotted path ({ 'board.id': ... }).
 * board-api and blast-api build their payloads this way.
 */
function readFlatKey(payload: unknown, path: string): unknown {
  if (!path.includes('.') || payload === null || typeof payload !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(payload, path)
    ? (payload as Record<string, unknown>)[path]
    : undefined;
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

  // A subject may be nested ({ board: { id } }) or a flat dotted key
  // ({ 'board.id': ... }); both are checked when both are present.
  for (const p of paths) {
    if (skipNoun && p.noun === skipNoun) continue;
    for (const value of [readPath(event.payload, p.path), readFlatKey(event.payload, p.path)]) {
      const id = asUuid(value);
      if (id) add(p.type, id);
    }
  }

  // The ingest envelope's project_id is a Bam project.
  if (event.source === 'bam') {
    const projectId = asUuid(event.projectId);
    if (projectId) add('bam.project', projectId);
  }

  const key = `${event.source}:${event.eventType}`;
  const participantPaths = PARTICIPANT_EVENTS[key];
  const participants = participantPaths
    ? [
        ...new Set(
          participantPaths
            .map((p) => asUuid(readPath(event.payload, p)))
            .filter((id): id is string => id !== null),
        ),
      ]
    : null;

  // Default deny: an event that is neither org-level nor about particular
  // people must name a subject, and a catalog event whose shape names an
  // entity id with no mapping is not delivered at all.
  const orgLevel = Object.prototype.hasOwnProperty.call(ORG_LEVEL_EVENTS, key);
  const def = getEventDefinition(event.source, event.eventType);
  const hasUnmappedIds = def ? unmappedIdFields(def).length > 0 : false;
  const complete = !hasUnmappedIds && (orgLevel || participants !== null || subjects.length > 0);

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
  if (!extracted.complete) {
    opts.logger.info(
      { source: opts.event.source, event_type: opts.event.eventType },
      'event-visibility: event names no checkable subject and is not org-level; not delivering',
    );
  }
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
  // member or above there. For an org-level event that is the whole check.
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
