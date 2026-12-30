import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Another user's personal calendar, and the events on it, are that user's
// alone. Team and project calendars are shared with the org. An event is
// visible when its calendar is visible, or when the viewer created it or is
// an attendee. The rule holds for listing and loading events, the
// timeline, minting an iCal feed token and serving the feed. A calendar
// connection syncs events into its target calendar, so it may target only
// a calendar the caller may manage (its owner, or an org admin or owner).

const ORG = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const VIEWER = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e';
const OTHER = '2d2d2d2d-2d2d-4d2d-8d2d-2d2d2d2d2d2d';
const CAL = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const EVENT = '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b';

const h = vi.hoisted(() => ({
  whereArgs: [] as unknown[],
  selectQueue: [] as unknown[][],
  inserted: [] as unknown[],
  updateWheres: [] as unknown[],
}));

vi.mock('../src/db/index.js', () => {
  function chain() {
    const obj: Record<string, unknown> = {};
    const rows = () => h.selectQueue.shift() ?? [];
    for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'set']) obj[m] = () => obj;
    obj.where = (arg: unknown) => {
      h.whereArgs.push(arg);
      return obj;
    };
    obj.limit = () => obj;
    obj.then = (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(rows()).then(resolve, reject);
    return obj;
  }
  return {
    db: {
      select: () => chain(),
      insert: () => ({
        values: (v: unknown) => {
          h.inserted.push(v);
          return { returning: async () => [{ id: 'new', ...(v as object) }] };
        },
      }),
      update: () => ({
        set: () => ({
          where: (arg: unknown) => {
            h.updateWheres.push(arg);
            return { returning: async () => [{ id: 'updated' }] };
          },
        }),
      }),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
  },
}));
vi.mock('../src/lib/secret-box.js', () => ({
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string | null) => v,
}));

import {
  listEvents,
  getEvent,
  updateEvent,
  deleteEvent,
  rsvpEvent,
} from '../src/services/event.service.js';
import { getTimeline } from '../src/services/timeline.service.js';
import { generateIcalToken, getIcalFeed } from '../src/services/ical.service.js';
import { createIcsConnection, createOAuthConnection } from '../src/services/external-sync.service.js';

const dialect = new PgDialect();
function render(arg: unknown) {
  return dialect.sqlToQuery(arg as SQL);
}

/** The where clause carries the event visibility rule for this viewer. */
function expectEventRuleFor(arg: unknown, viewer: string) {
  const { sql, params } = render(arg);
  expect(sql).toContain('exists (select 1 from "book_calendars" where');
  expect(sql).toContain('"book_calendars"."owner_user_id" = $');
  expect(sql).toContain('"book_calendars"."calendar_type" = $');
  expect(sql).toContain('"book_events"."created_by" = $');
  expect(sql).toContain('exists (select 1 from "book_event_attendees" where');
  expect(sql).toContain('"book_event_attendees"."user_id" = $');
  expect(params).toEqual(expect.arrayContaining([viewer, 'team', 'project']));
  expect(params.filter((p) => p === viewer).length).toBeGreaterThanOrEqual(3);
}

beforeEach(() => {
  h.whereArgs.length = 0;
  h.selectQueue.length = 0;
  h.inserted.length = 0;
  h.updateWheres.length = 0;
});

describe('event reads apply the visibility rule for the viewer', () => {
  it('listEvents filters to events the viewer may see', async () => {
    h.selectQueue.push([], [{ count: 0 }]);
    await listEvents({ organization_id: ORG, viewer_id: VIEWER } as never);
    expect(h.whereArgs.length).toBe(2);
    for (const where of h.whereArgs) expectEventRuleFor(where, VIEWER);
  });

  it('getEvent loads only an event the viewer may see', async () => {
    h.selectQueue.push([]);
    await expect(getEvent(EVENT, ORG, VIEWER)).rejects.toThrow('Event not found');
    expectEventRuleFor(h.whereArgs[0], VIEWER);
  });

  it('the timeline lists only events the viewer may see', async () => {
    h.selectQueue.push([]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    try {
      await getTimeline(ORG, VIEWER, '2026-01-01T00:00:00.000Z', '2026-01-08T00:00:00.000Z');
    } finally {
      vi.unstubAllGlobals();
    }
    expectEventRuleFor(h.whereArgs[0], VIEWER);
  });
});

describe('event changes apply the visibility rule for the caller', () => {
  it('an update of an event the caller may not see is not found and changes nothing', async () => {
    h.selectQueue.push([]);
    await expect(updateEvent(EVENT, ORG, VIEWER, {})).rejects.toThrow('Event not found');
    expectEventRuleFor(h.whereArgs[0], VIEWER);
    expect(h.updateWheres).toEqual([]);
  });

  it('a cancel of an event the caller may not see is not found and changes nothing', async () => {
    h.selectQueue.push([]);
    await expect(deleteEvent(EVENT, ORG, VIEWER)).rejects.toThrow('Event not found');
    expectEventRuleFor(h.whereArgs[0], VIEWER);
    expect(h.updateWheres).toEqual([]);
  });

  it('an RSVP to an event the caller may not see is not found', async () => {
    h.selectQueue.push([]);
    await expect(rsvpEvent(EVENT, ORG, VIEWER, 'accepted')).rejects.toThrow('Event not found');
    expectEventRuleFor(h.whereArgs[0], VIEWER);
  });

  it('an update and a cancel of a visible event write only through the same rule', async () => {
    // The caller created the event, so the edit rule (mayEditEvent) passes.
    h.selectQueue.push([{ id: EVENT, created_by: VIEWER }], []);
    await updateEvent(EVENT, ORG, VIEWER, { title: 'Moved' } as never);
    h.selectQueue.push([{ id: EVENT, created_by: VIEWER }], []);
    await deleteEvent(EVENT, ORG, VIEWER);
    expect(h.updateWheres.length).toBe(2);
    for (const where of h.updateWheres) expectEventRuleFor(where, VIEWER);
  });
});

describe('iCal feed tokens follow calendar visibility', () => {
  const personal = (owner: string) => ({ id: CAL, calendar_type: 'personal', owner_user_id: owner });

  it("refuses a token for another user's personal calendar and stores nothing", async () => {
    h.selectQueue.push([personal(OTHER)]);
    await expect(generateIcalToken(CAL, VIEWER, ORG)).rejects.toThrow('Calendar not found');
    expect(h.inserted).toEqual([]);
  });

  it('mints a token for the caller\'s own calendar and for a team calendar', async () => {
    h.selectQueue.push([personal(VIEWER)]);
    await generateIcalToken(CAL, VIEWER, ORG);
    h.selectQueue.push([{ id: CAL, calendar_type: 'team', owner_user_id: OTHER }]);
    await generateIcalToken(CAL, VIEWER, ORG);
    expect(h.inserted.length).toBe(2);
  });

  it("mints a token for the org-wide bureau calendar another user owns, as for a team calendar", async () => {
    h.selectQueue.push([{ id: CAL, calendar_type: 'bureau', owner_user_id: OTHER }]);
    await generateIcalToken(CAL, VIEWER, ORG);
    h.selectQueue.push([{ id: CAL, calendar_type: 'team', owner_user_id: OTHER }]);
    await generateIcalToken(CAL, VIEWER, ORG);
    expect(h.inserted).toEqual([
      expect.objectContaining({ calendar_id: CAL, user_id: VIEWER }),
      expect.objectContaining({ calendar_id: CAL, user_id: VIEWER }),
    ]);
  });

  it("serves nothing for a token whose user cannot see the calendar", async () => {
    h.selectQueue.push(
      [{ id: 't', calendar_id: CAL, user_id: VIEWER, token: 'x' }],
      [{ ...personal(OTHER), name: 'Private', timezone: 'UTC' }],
      [],
    );
    await expect(getIcalFeed('x')).rejects.toThrow('Invalid iCal feed token');
  });
});

describe('calendar connections target only a calendar the caller may manage', () => {
  const feed = { feed_url: 'https://calendar.example.org/team.ics', calendar_id: CAL };

  it("refuses an ICS connection into another user's calendar for a member", async () => {
    h.selectQueue.push([{ id: CAL, owner_user_id: OTHER }]);
    await expect(createIcsConnection(VIEWER, ORG, feed, false)).rejects.toThrow();
    expect(h.inserted).toEqual([]);
  });

  it("refuses by default when the caller's standing is not given", async () => {
    h.selectQueue.push([{ id: CAL, owner_user_id: OTHER }]);
    await expect(createIcsConnection(VIEWER, ORG, feed)).rejects.toThrow();
    expect(h.inserted).toEqual([]);
  });

  it('lets the calendar owner, or an org admin, connect a feed to it', async () => {
    h.selectQueue.push([{ id: CAL, owner_user_id: VIEWER }]);
    await createIcsConnection(VIEWER, ORG, feed, false);
    h.selectQueue.push([{ id: CAL, owner_user_id: OTHER }]);
    await createIcsConnection(VIEWER, ORG, feed, true);
    expect(h.inserted.length).toBe(2);
  });

  it("refuses an OAuth connection into another user's calendar for a member", async () => {
    h.selectQueue.push([{ id: CAL, owner_user_id: OTHER }]);
    await expect(
      createOAuthConnection(VIEWER, 'google', 'at', undefined, 'primary', 'inbound', CAL, {
        orgId: ORG,
        canManageAnyCalendar: false,
      }),
    ).rejects.toThrow();
    expect(h.inserted).toEqual([]);
  });
});
