import { randomUUID } from 'node:crypto';
import { eq, and, gte, lte, sql, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  bookCalendars,
  bookEvents,
  bookEventAttendees,
  organizationMemberships,
} from '../db/schema/index.js';
import { notFound, badRequest, forbidden } from '../lib/utils.js';
import { eventUrl } from '../lib/urls.js';
import { eventVisibleCondition } from '../lib/calendar-visibility.js';
import { buildSurfaceHuddleRoomName } from '@bigbluebam/shared';
import {
  BUREAU_CALENDAR_REFUSAL,
  BUREAU_ORGANIZER_REFUSAL,
  getCalendarForEvents,
  isBureauCalendar,
  mayCancelEvent,
  mayChangeEventFields,
  mayEditEvent,
  type CalendarEditor,
} from './calendar.service.js';

/**
 * Canonical LiveKit room for a Book-native event (D-4). Matches the v2
 * unified-call naming contract: the Bureau docked box auto-joins this room
 * for anyone viewing /book/events/{id} because the Book SPA advertises the
 * event id as its surface_id. The name comes from the shared helper
 * bureau-api mints with, so it carries the event's org like every huddle.
 */
export function buildBookHuddleRoomName(orgId: string, eventId: string): string {
  return buildSurfaceHuddleRoomName(orgId, 'book', eventId);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EventFilters {
  organization_id: string;
  /** The caller: only events visible to them are listed (lib/calendar-visibility.ts). */
  viewer_id: string;
  calendar_ids?: string[];
  start_after?: string;
  start_before?: string;
  status?: string;
  /** Events linked to one entity (e.g. a Bond deal's "Related" panel). */
  linked_entity_type?: string;
  linked_entity_id?: string;
  limit?: number;
  offset?: number;
}

export interface CreateEventInput {
  calendar_id: string;
  title: string;
  description?: string;
  location?: string;
  meeting_url?: string;
  start_at: string;
  end_at: string;
  all_day?: boolean;
  timezone?: string;
  recurrence_rule?: string;
  recurrence_end_at?: string;
  status?: string;
  visibility?: string;
  linked_entity_type?: string;
  linked_entity_id?: string;
  attendees?: Array<{
    user_id?: string;
    email: string;
    name?: string;
    is_organizer?: boolean;
  }>;
}

export interface UpdateEventInput {
  /** Move the event to this calendar; checked like createEvent's calendar_id. */
  calendar_id?: string;
  title?: string;
  description?: string;
  location?: string;
  meeting_url?: string | null;
  start_at?: string;
  end_at?: string;
  all_day?: boolean;
  timezone?: string;
  status?: string;
  visibility?: string;
}

// ---------------------------------------------------------------------------
// List events
// ---------------------------------------------------------------------------

export async function listEvents(filters: EventFilters) {
  const conditions = [
    eq(bookEvents.organization_id, filters.organization_id),
    eventVisibleCondition(filters.viewer_id),
  ];

  if (filters.calendar_ids && filters.calendar_ids.length > 0) {
    conditions.push(inArray(bookEvents.calendar_id, filters.calendar_ids));
  }

  if (filters.start_after) {
    conditions.push(gte(bookEvents.end_at, new Date(filters.start_after)));
  }

  if (filters.start_before) {
    conditions.push(lte(bookEvents.start_at, new Date(filters.start_before)));
  }

  if (filters.status) {
    conditions.push(eq(bookEvents.status, filters.status));
  }

  if (filters.linked_entity_type) {
    conditions.push(eq(bookEvents.linked_entity_type, filters.linked_entity_type));
  }

  if (filters.linked_entity_id) {
    conditions.push(eq(bookEvents.linked_entity_id, filters.linked_entity_id));
  }

  const limit = Math.min(filters.limit ?? 100, 500);
  const offset = filters.offset ?? 0;

  const [rows, countResult] = await Promise.all([
    db
      .select()
      .from(bookEvents)
      .where(and(...conditions))
      .orderBy(bookEvents.start_at)
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(bookEvents)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    total: countResult[0]?.count ?? 0,
    limit,
    offset,
  };
}

// ---------------------------------------------------------------------------
// Get event with attendees
// ---------------------------------------------------------------------------

/**
 * One event with its attendees, for a viewer. An event the viewer may not
 * see (on another user's personal calendar, and neither created nor
 * attended by the viewer) is reported as not found. Update, cancel and RSVP
 * go through the same check, so they neither change nor return an event
 * the caller cannot read. Update and cancel also need the edit rule
 * (getEventForEdit); RSVP needs only this one and an attendee row.
 */
export async function getEvent(id: string, orgId: string, viewerId: string) {
  const [event] = await db
    .select()
    .from(bookEvents)
    .where(visibleEventCondition(id, orgId, viewerId))
    .limit(1);

  if (!event) throw notFound('Event not found');

  const attendees = await db
    .select()
    .from(bookEventAttendees)
    .where(eq(bookEventAttendees.event_id, id));

  return { ...event, attendees };
}

/** This event, in this org, and visible to this viewer (lib/calendar-visibility.ts). */
function visibleEventCondition(id: string, orgId: string, viewerId: string) {
  return and(
    eq(bookEvents.id, id),
    eq(bookEvents.organization_id, orgId),
    eventVisibleCondition(viewerId),
  );
}

/**
 * Loads an event the caller is about to change or cancel. One the caller
 * cannot see is not found (getEvent); one they can see but may not edit
 * (calendar.service.ts mayEditEvent) is refused. Call before writing.
 * Returns the event and its calendar (null when the row is missing).
 */
async function getEventForEdit(id: string, orgId: string, editor: CalendarEditor) {
  const event = await getEvent(id, orgId, editor.id);

  const [calendar] = await db
    .select({
      calendar_type: bookCalendars.calendar_type,
      owner_user_id: bookCalendars.owner_user_id,
    })
    .from(bookCalendars)
    .where(and(eq(bookCalendars.id, event.calendar_id), eq(bookCalendars.organization_id, orgId)))
    .limit(1);

  if (!mayEditEvent(event, calendar ?? null, editor)) {
    throw forbidden(
      calendar && isBureauCalendar(calendar)
        ? BUREAU_CALENDAR_REFUSAL
        : 'Only the event creator, the calendar owner or an org admin or owner can change this event',
    );
  }
  return { event, calendar: calendar ?? null };
}

/** The input fields whose value differs from the stored event's. */
function changedEventFields(existing: Record<string, unknown>, input: UpdateEventInput): string[] {
  const dateFields = new Set(['start_at', 'end_at', 'recurrence_end_at']);
  return Object.entries(input)
    .filter(([field, value]) => {
      if (value === undefined) return false;
      const stored = existing[field];
      if (dateFields.has(field)) {
        const before = stored instanceof Date || typeof stored === 'string' ? new Date(stored).getTime() : null;
        return before !== new Date(value as string).getTime();
      }
      return (value ?? null) !== (stored ?? null);
    })
    .map(([field]) => field);
}

/**
 * Every attendee named by user_id must be a member of the event's org (an
 * organization_memberships row, the rule in @bigbluebam/db-stubs
 * orgMemberCondition). An attendee given only by email is an external
 * guest and is not checked. Call before writing anything.
 */
async function assertAttendeesInOrg(
  attendees: CreateEventInput['attendees'],
  orgId: string,
) {
  const ids = [
    ...new Set((attendees ?? []).map((a) => a.user_id).filter((id): id is string => !!id)),
  ];
  if (ids.length === 0) return;

  const rows = await db
    .select({ user_id: organizationMemberships.user_id })
    .from(organizationMemberships)
    .where(
      and(
        inArray(organizationMemberships.user_id, ids),
        eq(organizationMemberships.org_id, orgId),
      ),
    );

  const members = new Set(rows.map((r) => r.user_id));
  if (ids.some((id) => !members.has(id))) {
    throw badRequest('Every attendee given by user_id must be a member of this organization');
  }
}

// ---------------------------------------------------------------------------
// Create event
// ---------------------------------------------------------------------------

/**
 * `canManageAnyCalendar` is the caller's standing as an org admin or owner,
 * the same flag calendar edits take (calendar.service.ts CalendarEditor).
 */
export async function createEvent(
  input: CreateEventInput,
  orgId: string,
  userId: string,
  canManageAnyCalendar = false,
) {
  const startAt = new Date(input.start_at);
  const endAt = new Date(input.end_at);

  if (endAt <= startAt) {
    throw badRequest('End time must be after start time');
  }

  // The calendar must be in the caller's org and one the caller may add
  // events to (calendar.service.ts mayAddEventsToCalendar). Its iCal feed
  // serves whatever is on it, so check before writing anything.
  await getCalendarForEvents(input.calendar_id, orgId, { id: userId, canManageAny: canManageAnyCalendar });

  // Attendees named by user_id must belong to this org: an attendee's
  // events in their own orgs count against their free/busy time
  // (availability.service.ts getAvailability).
  await assertAttendeesInOrg(input.attendees, orgId);

  // D-4: every Book-native event without an explicit external meeting URL
  // gets the canonical huddle room + a deep link to the event page as its
  // join URL. Pre-generate the id so the URL/room land in the same insert.
  const eventId = randomUUID();
  const hasExternalMeetingUrl = !!input.meeting_url;

  const [event] = await db
    .insert(bookEvents)
    .values({
      id: eventId,
      calendar_id: input.calendar_id,
      organization_id: orgId,
      title: input.title,
      description: input.description,
      location: input.location,
      meeting_url: hasExternalMeetingUrl ? input.meeting_url : eventUrl(eventId),
      livekit_room_name: hasExternalMeetingUrl
        ? null
        : buildBookHuddleRoomName(orgId, eventId),
      start_at: startAt,
      end_at: endAt,
      all_day: input.all_day ?? false,
      timezone: input.timezone ?? 'UTC',
      recurrence_rule: input.recurrence_rule,
      recurrence_end_at: input.recurrence_end_at ? new Date(input.recurrence_end_at) : undefined,
      status: input.status ?? 'confirmed',
      visibility: input.visibility ?? 'busy',
      linked_entity_type: input.linked_entity_type,
      linked_entity_id: input.linked_entity_id,
      created_by: userId,
    })
    .returning();

  // Add attendees
  if (input.attendees && input.attendees.length > 0) {
    await db.insert(bookEventAttendees).values(
      input.attendees.map((a) => ({
        event_id: event!.id,
        user_id: a.user_id,
        email: a.email,
        name: a.name,
        is_organizer: a.is_organizer ?? false,
      })),
    );
  }

  return event!;
}

// ---------------------------------------------------------------------------
// Update event
// ---------------------------------------------------------------------------

/**
 * `canManageAnyCalendar` is the caller's standing as an org admin or owner,
 * as for createEvent. The caller must be allowed to edit the event
 * (getEventForEdit), and, when moving it, to add events to the new calendar.
 * On the bureau calendar a non-admin (the booking's organizer) may change
 * only its descriptive fields (calendar.service.ts mayChangeEventFields);
 * a field sent with its stored value is not a change.
 */
export async function updateEvent(
  id: string,
  orgId: string,
  viewerId: string,
  input: UpdateEventInput,
  canManageAnyCalendar = false,
) {
  const editor: CalendarEditor = { id: viewerId, canManageAny: canManageAnyCalendar };
  const { event: existing, calendar } = await getEventForEdit(id, orgId, editor);

  if (!mayChangeEventFields(calendar, editor, changedEventFields(existing, input))) {
    throw forbidden(BUREAU_ORGANIZER_REFUSAL);
  }

  // Moving the event puts it on another calendar: the same check as createEvent.
  if (input.calendar_id !== undefined && input.calendar_id !== existing.calendar_id) {
    await getCalendarForEvents(input.calendar_id, orgId, editor);
  }

  const updates: Record<string, unknown> = { ...input, updated_at: new Date() };
  if (input.start_at) updates.start_at = new Date(input.start_at);
  if (input.end_at) updates.end_at = new Date(input.end_at);

  const [updated] = await db
    .update(bookEvents)
    .set(updates)
    .where(visibleEventCondition(id, orgId, viewerId))
    .returning();

  if (!updated) throw notFound('Event not found');
  return updated;
}

// ---------------------------------------------------------------------------
// Delete/cancel event
// ---------------------------------------------------------------------------

/**
 * Cancels an event; the same edit rule as updateEvent. On the bureau
 * calendar only an org admin or owner may cancel here
 * (calendar.service.ts mayCancelEvent); the booking's organizer cancels in
 * Bureau, which cancels this event too.
 */
export async function deleteEvent(
  id: string,
  orgId: string,
  viewerId: string,
  canManageAnyCalendar = false,
) {
  const editor: CalendarEditor = { id: viewerId, canManageAny: canManageAnyCalendar };
  const { calendar } = await getEventForEdit(id, orgId, editor);
  if (!mayCancelEvent(calendar, editor)) {
    throw forbidden(BUREAU_CALENDAR_REFUSAL);
  }

  // Soft-cancel rather than hard-delete
  const [updated] = await db
    .update(bookEvents)
    .set({ status: 'cancelled', updated_at: new Date() })
    .where(visibleEventCondition(id, orgId, viewerId))
    .returning();

  if (!updated) throw notFound('Event not found');
  return updated;
}

// ---------------------------------------------------------------------------
// RSVP
// ---------------------------------------------------------------------------

export async function rsvpEvent(
  eventId: string,
  orgId: string,
  userId: string,
  responseStatus: string,
) {
  // The event must exist and be visible to the caller
  await getEvent(eventId, orgId, userId);

  const [attendee] = await db
    .select()
    .from(bookEventAttendees)
    .where(
      and(
        eq(bookEventAttendees.event_id, eventId),
        eq(bookEventAttendees.user_id, userId),
      ),
    )
    .limit(1);

  if (!attendee) throw notFound('You are not an attendee of this event');

  const [updated] = await db
    .update(bookEventAttendees)
    .set({ response_status: responseStatus, updated_at: new Date() })
    .where(eq(bookEventAttendees.id, attendee.id))
    .returning();

  return updated!;
}
