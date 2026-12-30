// Who may see a calendar and its events. One rule, used by every read:
//
//   - a calendar is visible to its owner, and the shared calendar types
//     (team, project, and the org-wide bureau calendar of room bookings)
//     are visible to everyone in the org; another user's personal calendar
//     is not (listCalendars, iCal feed tokens);
//   - an event is visible when its calendar is visible, or when the viewer
//     created it or is one of its attendees (listEvents, getEvent, the
//     timeline).
//
// The rule itself, and the list of shared calendar types, live in
// @bigbluebam/shared (book-calendar-visibility.ts), so the platform
// can_access preflight for 'book.event' (apps/api visibility.service.ts)
// answers exactly as these reads do. This file turns it into SQL.
//
// Free/busy views (availability) read events through their own queries and
// never return titles or details, so they are outside this rule.

import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import {
  BOOK_SHARED_CALENDAR_TYPES,
  isBookCalendarVisibleTo,
  type BookCalendarVisibilityFields,
} from '@bigbluebam/shared';
import { bookCalendars, bookEvents, bookEventAttendees } from '../db/schema/index.js';

/** Calendar types every member of the org may see. */
export const SHARED_CALENDAR_TYPES: readonly string[] = BOOK_SHARED_CALENDAR_TYPES;

export type CalendarVisibilityFields = BookCalendarVisibilityFields;

/** The rule for one loaded calendar row. */
export function isCalendarVisibleTo(calendar: CalendarVisibilityFields, userId: string): boolean {
  return isBookCalendarVisibleTo(calendar, userId);
}

/** The rule as a condition on book_calendars rows. */
export function calendarVisibleCondition(userId: string): SQL {
  return or(
    eq(bookCalendars.owner_user_id, userId),
    ...SHARED_CALENDAR_TYPES.map((type) => eq(bookCalendars.calendar_type, type)),
  )!;
}

/** The event rule as a condition on book_events rows. */
export function eventVisibleCondition(userId: string): SQL {
  const visibleCalendar = sql`exists (select 1 from ${bookCalendars} where ${and(
    eq(bookCalendars.id, bookEvents.calendar_id),
    calendarVisibleCondition(userId),
  )})`;
  const attending = sql`exists (select 1 from ${bookEventAttendees} where ${and(
    eq(bookEventAttendees.event_id, bookEvents.id),
    eq(bookEventAttendees.user_id, userId),
  )})`;
  return or(visibleCalendar, eq(bookEvents.created_by, userId), attending)!;
}
