import { eq, and, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bookCalendars } from '../db/schema/index.js';
import { notFound, badRequest, forbidden } from '../lib/utils.js';
import {
  calendarVisibleCondition,
  isCalendarVisibleTo,
  type CalendarVisibilityFields,
} from '../lib/calendar-visibility.js';

/** Who is changing a calendar: its owner may; anyone else needs canManageAny (an org admin or owner). */
export interface CalendarEditor {
  id: string;
  canManageAny: boolean;
}

// A calendar with no owner (owner_user_id null) is managed by org admins and owners only.
// External connections use the same rule for the calendar they sync into.
export function mayManageCalendar(calendar: { owner_user_id: string | null }, editor: CalendarEditor): boolean {
  return editor.canManageAny || calendar.owner_user_id === editor.id;
}

export function assertMayManageCalendar(calendar: { owner_user_id: string | null }, editor: CalendarEditor) {
  if (!mayManageCalendar(calendar, editor)) {
    throw forbidden('Only the calendar owner or an org admin or owner can change this calendar');
  }
}

/**
 * Who may put an event on a calendar (create one there, or move one onto
 * it). The calendar's iCal feed serves every event on it to its
 * subscribers, so this is a write to the calendar:
 *   - anyone who may manage the calendar (its owner, or an org admin or
 *     owner), the same rule as editing it;
 *   - any member who can see a shared calendar (team, project, bureau),
 *     the read rule in lib/calendar-visibility.ts.
 * Another member's personal or booking calendar is not open to others.
 */
export function mayAddEventsToCalendar(calendar: CalendarVisibilityFields, editor: CalendarEditor): boolean {
  return mayManageCalendar(calendar, editor) || isCalendarVisibleTo(calendar, editor.id);
}

/**
 * Who may change or cancel an event they can see. The one rule for event
 * writes (updateEvent, deleteEvent in event.service.ts):
 *   - the event's creator;
 *   - anyone who may add events to the event's calendar
 *     (mayAddEventsToCalendar): its owner, an org admin or owner, or any
 *     member who can see a shared calendar (team, project, bureau).
 * Being an attendee is not enough: an attendee answers with an RSVP, which
 * is a separate route. `calendar` is null when the event's calendar row is
 * missing; then only the creator or an org admin or owner may edit.
 */
export function mayEditEvent(
  event: { created_by: string | null },
  calendar: CalendarVisibilityFields | null,
  editor: CalendarEditor,
): boolean {
  if (event.created_by !== null && event.created_by === editor.id) return true;
  if (!calendar) return editor.canManageAny;
  return mayAddEventsToCalendar(calendar, editor);
}

/**
 * Loads a calendar an event is about to be put on. A calendar that is not
 * in the caller's org is reported as not found; one the caller may not add
 * events to is refused. Call before writing anything.
 */
export async function getCalendarForEvents(id: string, orgId: string, editor: CalendarEditor) {
  const calendar = await getCalendar(id, orgId);
  if (!mayAddEventsToCalendar(calendar, editor)) {
    throw forbidden('Only the calendar owner or an org admin or owner can add events to this calendar');
  }
  return calendar;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CalendarFilters {
  organization_id: string;
  user_id: string;
  calendar_type?: string;
}

export interface CreateCalendarInput {
  name: string;
  description?: string;
  color?: string;
  calendar_type?: string;
  timezone?: string;
  project_id?: string;
}

export interface UpdateCalendarInput {
  name?: string;
  description?: string;
  color?: string;
  timezone?: string;
}

// ---------------------------------------------------------------------------
// List calendars
// ---------------------------------------------------------------------------

export async function listCalendars(filters: CalendarFilters) {
  const conditions = [
    eq(bookCalendars.organization_id, filters.organization_id),
    calendarVisibleCondition(filters.user_id),
  ];

  if (filters.calendar_type) {
    conditions.push(eq(bookCalendars.calendar_type, filters.calendar_type));
  }

  const rows = await db
    .select()
    .from(bookCalendars)
    .where(and(...conditions))
    .orderBy(desc(bookCalendars.created_at));

  // Auto-provision a default personal calendar on first read so users are
  // never stranded without a calendar to attach events to. Idempotent:
  // subsequent calls find the row and skip creation.
  if (rows.length === 0) {
    const [created] = await db
      .insert(bookCalendars)
      .values({
        organization_id: filters.organization_id,
        owner_user_id: filters.user_id,
        name: 'My Calendar',
        color: '#3b82f6',
        calendar_type: 'personal',
        is_default: true,
        timezone: 'UTC',
      })
      .returning();

    if (created) {
      rows.push(created);
    }
  }

  return { data: rows };
}

// ---------------------------------------------------------------------------
// Get calendar
// ---------------------------------------------------------------------------

export async function getCalendar(id: string, orgId: string) {
  const [calendar] = await db
    .select()
    .from(bookCalendars)
    .where(and(eq(bookCalendars.id, id), eq(bookCalendars.organization_id, orgId)))
    .limit(1);

  if (!calendar) throw notFound('Calendar not found');
  return calendar;
}

// ---------------------------------------------------------------------------
// Create calendar
// ---------------------------------------------------------------------------

export async function createCalendar(
  input: CreateCalendarInput,
  orgId: string,
  userId: string,
) {
  const [calendar] = await db
    .insert(bookCalendars)
    .values({
      organization_id: orgId,
      owner_user_id: userId,
      name: input.name,
      description: input.description,
      color: input.color ?? '#3b82f6',
      calendar_type: input.calendar_type ?? 'personal',
      timezone: input.timezone ?? 'UTC',
      project_id: input.project_id,
    })
    .returning();

  return calendar!;
}

// ---------------------------------------------------------------------------
// Update calendar
// ---------------------------------------------------------------------------

export async function updateCalendar(
  id: string,
  orgId: string,
  input: UpdateCalendarInput,
  editor: CalendarEditor,
) {
  const existing = await getCalendar(id, orgId);
  assertMayManageCalendar(existing, editor);

  const [updated] = await db
    .update(bookCalendars)
    .set({
      ...input,
      updated_at: new Date(),
    })
    .where(and(eq(bookCalendars.id, id), eq(bookCalendars.organization_id, orgId)))
    .returning();

  if (!updated) throw notFound('Calendar not found');
  return updated;
}

// ---------------------------------------------------------------------------
// Delete calendar
// ---------------------------------------------------------------------------

export async function deleteCalendar(id: string, orgId: string, editor: CalendarEditor) {
  const existing = await getCalendar(id, orgId);
  assertMayManageCalendar(existing, editor);
  if (existing.is_default) {
    throw badRequest('Cannot delete default calendar');
  }

  const [deleted] = await db
    .delete(bookCalendars)
    .where(and(eq(bookCalendars.id, id), eq(bookCalendars.organization_id, orgId)))
    .returning({ id: bookCalendars.id });

  if (!deleted) throw notFound('Calendar not found');
  return deleted;
}
