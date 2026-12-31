import { eq, and, desc, ne } from 'drizzle-orm';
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

/**
 * The per-org bureau calendar holds Bureau's room bookings. Each event on it
 * mirrors a bureau_bookings row, and Bureau writes them through the internal
 * routes (internal.routes.ts POST /internal/events and its cancel). Its
 * owner_user_id is whoever booked first in the org, which grants nothing.
 * Through Book's user-facing routes:
 *   - only an org admin or owner may manage it or put an event on it;
 *   - only an event's creator (the booking's organizer) or an org admin or
 *     owner may change one of its events (mayEditEvent), and the organizer
 *     only its descriptive fields (mayChangeEventFields);
 *   - only an org admin or owner may cancel one (mayCancelEvent).
 * A change made in Book does not reach the Bureau booking (Book never calls
 * Bureau; Bureau's changes reach Book through the internal routes), so
 * everyone else is sent to Bureau.
 */
export function isBureauCalendar(calendar: { calendar_type: string }): boolean {
  return calendar.calendar_type === 'bureau';
}

export const BUREAU_CALENDAR_REFUSAL = 'Room bookings are managed in Bureau. Change or cancel the booking there.';

/**
 * Who may manage a calendar (rename it, delete it, sync a feed into it):
 * its owner or an org admin or owner. A calendar with no owner
 * (owner_user_id null), and the bureau calendar, are managed by org admins
 * and owners only. External connections use the same rule for the calendar
 * they sync into.
 */
export function mayManageCalendar(calendar: CalendarVisibilityFields, editor: CalendarEditor): boolean {
  if (editor.canManageAny) return true;
  if (isBureauCalendar(calendar)) return false;
  return calendar.owner_user_id === editor.id;
}

export function assertMayManageCalendar(calendar: CalendarVisibilityFields, editor: CalendarEditor) {
  if (!mayManageCalendar(calendar, editor)) {
    throw forbidden(
      isBureauCalendar(calendar)
        ? BUREAU_CALENDAR_REFUSAL
        : 'Only the calendar owner or an org admin or owner can change this calendar',
    );
  }
}

/**
 * Who may put an event on a calendar (create one there, or move one onto
 * it). The calendar's iCal feed serves every event on it to its
 * subscribers, so this is a write to the calendar:
 *   - anyone who may manage the calendar (its owner, or an org admin or
 *     owner), the same rule as editing it;
 *   - any member who can see a shared team or project calendar, the read
 *     rule in lib/calendar-visibility.ts.
 * The bureau calendar is shared for reading but written by Bureau, so only
 * an org admin or owner may add to it here (isBureauCalendar). Another
 * member's personal or booking calendar is not open to others.
 */
export function mayAddEventsToCalendar(calendar: CalendarVisibilityFields, editor: CalendarEditor): boolean {
  if (mayManageCalendar(calendar, editor)) return true;
  if (isBureauCalendar(calendar)) return false;
  return isCalendarVisibleTo(calendar, editor.id);
}

/**
 * Who may change or cancel an event they can see. The one rule for event
 * writes (updateEvent, deleteEvent in event.service.ts):
 *   - the event's creator (for a room booking, its organizer);
 *   - anyone who may add events to the event's calendar
 *     (mayAddEventsToCalendar): its owner, an org admin or owner, or any
 *     member who can see a shared team or project calendar. On the bureau
 *     calendar that leaves only an org admin or owner.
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
 * The fields a room booking's organizer may change in Book. Bureau holds the
 * booking's times and state, and a change made here never reaches it, so on
 * the bureau calendar an editor who is not an org admin or owner (that is,
 * the organizer, the only other editor mayEditEvent lets through) may change
 * only these descriptive fields. Cancelling is refused them too
 * (mayCancelEvent).
 */
export const BUREAU_ORGANIZER_FIELDS: readonly string[] = ['title', 'description', 'location'];

export const BUREAU_ORGANIZER_REFUSAL =
  "Room bookings are managed in Bureau. Change the booking's time there; here you can change its title, description and location.";

/**
 * Whether an editor who passed mayEditEvent may change these fields of the
 * event (`changed`: the fields whose new value differs from the stored one).
 * Only the bureau calendar limits them, and only for a non-admin.
 */
export function mayChangeEventFields(
  calendar: CalendarVisibilityFields | null,
  editor: CalendarEditor,
  changed: readonly string[],
): boolean {
  if (!calendar || !isBureauCalendar(calendar) || editor.canManageAny) return true;
  return changed.every((field) => BUREAU_ORGANIZER_FIELDS.includes(field));
}

/**
 * Whether an editor who passed mayEditEvent may cancel the event
 * (deleteEvent). On the bureau calendar only an org admin or owner may: a
 * cancel made here would leave the Bureau booking active and its room held,
 * so the organizer is sent to Bureau (BUREAU_CALENDAR_REFUSAL), whose own
 * cancel cancels this event through the internal routes.
 */
export function mayCancelEvent(calendar: CalendarVisibilityFields | null, editor: CalendarEditor): boolean {
  if (!calendar || !isBureauCalendar(calendar)) return true;
  return editor.canManageAny;
}

/**
 * Loads a calendar an event is about to be put on. A calendar that is not
 * in the caller's org is reported as not found; one the caller may not add
 * events to is refused. Call before writing anything.
 */
export async function getCalendarForEvents(id: string, orgId: string, editor: CalendarEditor) {
  const calendar = await getCalendar(id, orgId);
  if (!mayAddEventsToCalendar(calendar, editor)) {
    throw forbidden(
      isBureauCalendar(calendar)
        ? BUREAU_CALENDAR_REFUSAL
        : 'Only the calendar owner or an org admin or owner can add events to this calendar',
    );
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
  // never stranded without a calendar to attach events to. The test is
  // whether the user owns a calendar they may add events to: the shared
  // bureau calendar is visible to everyone, and owning its row (by booking
  // a room first) grants nothing (isBureauCalendar), so neither counts.
  // Idempotent: subsequent calls find the row and skip creation.
  const ownsCalendar = (list: Array<{ owner_user_id: string | null; calendar_type: string }>) =>
    list.some((r) => r.owner_user_id === filters.user_id && !isBureauCalendar(r));
  let hasOwnCalendar = ownsCalendar(rows);
  if (!hasOwnCalendar && filters.calendar_type) {
    // The rows above are one type only; look at every type the user owns.
    const owned = await db
      .select({ owner_user_id: bookCalendars.owner_user_id, calendar_type: bookCalendars.calendar_type })
      .from(bookCalendars)
      .where(
        and(
          eq(bookCalendars.organization_id, filters.organization_id),
          eq(bookCalendars.owner_user_id, filters.user_id),
          ne(bookCalendars.calendar_type, 'bureau'),
        ),
      )
      .limit(1);
    hasOwnCalendar = ownsCalendar(owned);
  }

  if (!hasOwnCalendar) {
    // Two first loads at once (two tabs, a page and a prefetch) both get
    // here. The partial unique index on (organization_id, owner_user_id)
    // WHERE is_default (migration 0426) lets only one insert land; the other
    // does nothing and reads the row that did. No conflict target on purpose
    // (see apps/api/src/services/dedupe-decisions.service.ts): untargeted, it
    // matches whichever unique index the database has, so this works the
    // same before 0426 is applied, only without the guard.
    let [created] = await db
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
      .onConflictDoNothing()
      .returning();

    if (!created) {
      [created] = await db
        .select()
        .from(bookCalendars)
        .where(
          and(
            eq(bookCalendars.organization_id, filters.organization_id),
            eq(bookCalendars.owner_user_id, filters.user_id),
            eq(bookCalendars.is_default, true),
          ),
        )
        .limit(1);
    }

    // Newest first, as the query orders them; left out of a list filtered to
    // another type, and not listed twice.
    if (
      created &&
      (!filters.calendar_type || filters.calendar_type === created.calendar_type) &&
      !rows.some((r) => r.id === created!.id)
    ) {
      rows.unshift(created);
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
