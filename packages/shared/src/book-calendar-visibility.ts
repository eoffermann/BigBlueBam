// Book calendar and event visibility rule.
//
// One definition, shared by book-api (apps/book-api/src/lib/calendar-visibility.ts:
// listCalendars, listEvents, getEvent, the timeline, iCal feed tokens and
// the feed itself) and the platform visibility preflight in apps/api
// (can_access for entity_type 'book.event'), so the two cannot drift.
//
//   - a calendar is visible to its owner, and the shared calendar types
//     (team, project, and the org-wide bureau calendar that holds every
//     Bureau room booking) are visible to everyone in the org; another
//     user's personal or booking calendar is not. Org admins and owners
//     are not elevated: another user's personal calendar stays theirs.
//   - an event is visible when its calendar is visible, or when the viewer
//     created it or is one of its attendees.
//
// Whether the viewer's role may read Book at all is not decided here: the
// read routes carry requireOrgRole('viewer') and requireCan('book.event.get')
// (or .list), and the preflight checks the same gate after this rule
// (apps/api/src/services/visibility-read-permission.ts). A guest reads no
// Book event.

/** Calendar types every member of the org may see. */
export const BOOK_SHARED_CALENDAR_TYPES: readonly string[] = Object.freeze(['team', 'project', 'bureau']);

export interface BookCalendarVisibilityFields {
  calendar_type: string;
  owner_user_id: string | null;
}

/** The calendar rule for one loaded calendar row. */
export function isBookCalendarVisibleTo(calendar: BookCalendarVisibilityFields, userId: string): boolean {
  return calendar.owner_user_id === userId || BOOK_SHARED_CALENDAR_TYPES.includes(calendar.calendar_type);
}

export interface BookEventVisibilityFacts {
  created_by: string | null;
  /** The event's calendar, or null when it could not be loaded. */
  calendar: BookCalendarVisibilityFields | null;
}

/**
 * The event rule for one loaded event. `isAttendee` is asked only when the
 * creator and calendar checks do not already decide it.
 */
export async function isBookEventVisibleTo(
  event: BookEventVisibilityFacts,
  userId: string,
  isAttendee: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (event.created_by === userId) return true;
  if (event.calendar && isBookCalendarVisibleTo(event.calendar, userId)) return true;
  return await isAttendee();
}
