import { describe, it, expect } from 'vitest';
import {
  BOOK_SHARED_CALENDAR_TYPES,
  isBookCalendarVisibleTo,
  isBookEventVisibleTo,
} from './book-calendar-visibility.js';

const ME = 'me';
const OTHER = 'other';

describe('isBookCalendarVisibleTo', () => {
  it('shares team, project and the org-wide bureau calendar with the org', () => {
    expect([...BOOK_SHARED_CALENDAR_TYPES]).toEqual(['team', 'project', 'bureau']);
    for (const calendar_type of BOOK_SHARED_CALENDAR_TYPES) {
      expect(isBookCalendarVisibleTo({ calendar_type, owner_user_id: OTHER }, ME)).toBe(true);
    }
  });

  it("keeps another user's personal and booking calendars to that user", () => {
    for (const calendar_type of ['personal', 'booking']) {
      expect(isBookCalendarVisibleTo({ calendar_type, owner_user_id: OTHER }, ME)).toBe(false);
      expect(isBookCalendarVisibleTo({ calendar_type, owner_user_id: ME }, ME)).toBe(true);
    }
  });
});

describe('isBookEventVisibleTo', () => {
  const personal = { calendar_type: 'personal', owner_user_id: OTHER };

  it("shows an event on another user's personal calendar only to its creator or an attendee", async () => {
    expect(await isBookEventVisibleTo({ created_by: OTHER, calendar: personal }, ME, () => false)).toBe(false);
    expect(await isBookEventVisibleTo({ created_by: OTHER, calendar: personal }, ME, () => true)).toBe(true);
    expect(await isBookEventVisibleTo({ created_by: ME, calendar: personal }, ME, () => false)).toBe(true);
  });

  it('shows an event on a bureau calendar to every member without asking about attendance', async () => {
    let asked = false;
    const bureau = { calendar_type: 'bureau', owner_user_id: OTHER };
    const visible = await isBookEventVisibleTo({ created_by: OTHER, calendar: bureau }, ME, () => {
      asked = true;
      return false;
    });
    expect(visible).toBe(true);
    expect(asked).toBe(false);
  });
});
