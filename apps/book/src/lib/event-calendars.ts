/** The slice of the signed-in user the picker reads. */
export interface EventPickerUser {
  role?: string | null;
  is_superuser?: boolean;
}

/**
 * The calendars the event form offers. The bureau calendar holds Bureau's
 * room bookings, which Bureau writes; book-api lets only an org admin or
 * owner (or a SuperUser) add events to it (calendar.service.ts
 * isBureauCalendar), so it is left out for everyone else. An event already
 * on it (edited by its organizer) keeps it, so the picker still shows the
 * event's own calendar.
 */
export function calendarsForEventPicker<C extends { id: string; calendar_type: string }>(
  calendars: C[],
  user: EventPickerUser | null | undefined,
  currentCalendarId?: string,
): C[] {
  const mayAddToBureau = user?.is_superuser === true || user?.role === 'admin' || user?.role === 'owner';
  if (mayAddToBureau) return calendars;
  return calendars.filter((c) => c.calendar_type !== 'bureau' || c.id === currentCalendarId);
}
