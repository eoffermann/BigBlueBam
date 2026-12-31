/** The slice of the signed-in user these helpers read. */
export interface EventPickerUser {
  role?: string | null;
  is_superuser?: boolean;
}

/**
 * The bureau calendar holds Bureau's room bookings, which Bureau writes.
 * book-api lets only an org admin or owner (or a SuperUser) add events to
 * it, manage it, or sync a feed into it (calendar.service.ts
 * isBureauCalendar and mayManageCalendar).
 */
export function isBureauCalendar(calendar: { calendar_type: string }): boolean {
  return calendar.calendar_type === 'bureau';
}

/** True for an org admin or owner, or a SuperUser: the users book-api lets write to the bureau calendar. */
export function mayWriteBureauCalendar(user: EventPickerUser | null | undefined): boolean {
  return user?.is_superuser === true || user?.role === 'admin' || user?.role === 'owner';
}

/**
 * The calendars a picker that puts events on a calendar offers (the event
 * form, a feed connection's target). The bureau calendar is left out for
 * anyone who may not write to it. An event already on it (edited by its
 * organizer) keeps it, so the picker still shows the event's own calendar.
 */
export function calendarsForEventPicker<C extends { id: string; calendar_type: string }>(
  calendars: C[],
  user: EventPickerUser | null | undefined,
  currentCalendarId?: string,
): C[] {
  if (mayWriteBureauCalendar(user)) return calendars;
  return calendars.filter((c) => !isBureauCalendar(c) || c.id === currentCalendarId);
}
