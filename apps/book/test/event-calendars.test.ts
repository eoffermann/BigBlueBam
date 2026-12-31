import { describe, it, expect } from 'vitest';
import { calendarsForEventPicker } from '../src/lib/event-calendars';

// The event form's calendar picker leaves out the bureau calendar of room
// bookings unless the user may add events to it (an org admin or owner, or
// a SuperUser), the rule book-api applies (calendar.service.ts
// isBureauCalendar). Editing an event already on it keeps it selectable.

function cal(id: string, calendar_type: string) {
  return { id, calendar_type };
}

const calendars = [cal('personal', 'personal'), cal('team', 'team'), cal('bureau', 'bureau')];

function ids(list: Array<{ id: string }>) {
  return list.map((c) => c.id);
}

describe('calendarsForEventPicker', () => {
  it('leaves the bureau calendar out for a member, and keeps team and personal calendars', () => {
    expect(ids(calendarsForEventPicker(calendars, { role: 'member' }))).toEqual(['personal', 'team']);
    expect(ids(calendarsForEventPicker(calendars, null))).toEqual(['personal', 'team']);
  });

  it('offers it to an org admin, an org owner and a SuperUser', () => {
    expect(ids(calendarsForEventPicker(calendars, { role: 'admin' }))).toEqual(['personal', 'team', 'bureau']);
    expect(ids(calendarsForEventPicker(calendars, { role: 'owner' }))).toEqual(['personal', 'team', 'bureau']);
    expect(ids(calendarsForEventPicker(calendars, { role: 'member', is_superuser: true }))).toEqual([
      'personal',
      'team',
      'bureau',
    ]);
  });

  it("keeps it for a member editing an event that is already on it", () => {
    expect(ids(calendarsForEventPicker(calendars, { role: 'member' }, 'bureau'))).toEqual([
      'personal',
      'team',
      'bureau',
    ]);
  });
});
