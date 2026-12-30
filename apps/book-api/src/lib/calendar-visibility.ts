// Who may see a calendar and its events. One rule, used by every read:
//
//   - a calendar is visible to its owner, and team and project calendars
//     are visible to everyone in the org; another user's personal calendar
//     is not (listCalendars, iCal feed tokens);
//   - an event is visible when its calendar is visible, or when the viewer
//     created it or is one of its attendees (listEvents, getEvent, the
//     timeline).
//
// Free/busy views (availability) read events through their own queries and
// never return titles or details, so they are outside this rule.

import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { bookCalendars, bookEvents, bookEventAttendees } from '../db/schema/index.js';

/** Calendar types every member of the org may see. */
export const SHARED_CALENDAR_TYPES: readonly string[] = ['team', 'project'];

export interface CalendarVisibilityFields {
  calendar_type: string;
  owner_user_id: string | null;
}

/** The rule for one loaded calendar row. */
export function isCalendarVisibleTo(calendar: CalendarVisibilityFields, userId: string): boolean {
  return calendar.owner_user_id === userId || SHARED_CALENDAR_TYPES.includes(calendar.calendar_type);
}

/** The rule as a condition on book_calendars rows. */
export function calendarVisibleCondition(userId: string): SQL {
  return or(
    eq(bookCalendars.owner_user_id, userId),
    eq(bookCalendars.calendar_type, 'team'),
    eq(bookCalendars.calendar_type, 'project'),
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
