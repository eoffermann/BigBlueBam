import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Three rules about who an event involves and who may change it:
//   - An attendee named by user_id must be a member of the event's org.
//     An attendee given only by email is an external guest.
//   - Free/busy time is computed from the Book events of the org being
//     asked about: the caller's org for member queries, the booking page's
//     org for public slots.
//   - Changing or cancelling an event needs the edit rule
//     (calendar.service.ts mayEditEvent): the event's creator, the
//     calendar's owner, an org admin or owner, or any member on a shared
//     calendar. An attendee who is none of these may still RSVP.

const { mockSelect, mockInsert, mockUpdate } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' },
}));

const ORG_A = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const ORG_B = 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3';
const CALLER = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const OTHER = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';
const MEMBER = 'c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5';
const OUTSIDER = 'c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6';
const CAL = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3';
const EVENT = 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3';

const dialect = new PgDialect();

/** A drizzle query chain that resolves to `rows` however it is finished. */
function chain(rows: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  for (const m of ['from', 'where', 'limit', 'orderBy', 'set', 'values', 'offset', 'leftJoin', 'innerJoin']) {
    obj[m] = vi.fn(() => obj);
  }
  obj.returning = vi.fn(async () => rows);
  return obj;
}

/** Every WHERE clause the service sent to db.select(), as SQL text and parameters. */
function selectWhereQueries(): Array<{ sql: string; params: unknown[] }> {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  for (const result of mockSelect.mock.results) {
    const where = (result.value as any)?.where;
    if (!where?.mock) continue;
    for (const call of where.mock.calls) {
      queries.push(dialect.sqlToQuery(call[0]));
    }
  }
  return queries;
}

/** The parameter bound to `column = $n` in a rendered query, or undefined. */
function paramFor(query: { sql: string; params: unknown[] }, column: string): unknown {
  const m = new RegExp(`${column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} = \\$(\\d+)`).exec(query.sql);
  return m ? query.params[Number(m[1]) - 1] : undefined;
}

/** True when some select looked up the event's calendar by its id AND the org. */
function lookedUpCalendarInOrg(calendarId: string, orgId: string): boolean {
  return selectWhereQueries().some(({ sql, params }) => {
    const m = /^\("book_calendars"\."id" = \$(\d+) and "book_calendars"\."organization_id" = \$(\d+)\)$/.exec(sql);
    return !!m && params[Number(m[1]) - 1] === calendarId && params[Number(m[2]) - 1] === orgId;
  });
}

function calendar(overrides: Record<string, unknown> = {}) {
  return {
    id: CAL,
    organization_id: ORG_A,
    owner_user_id: OTHER,
    calendar_type: 'personal',
    name: 'Calendar',
    is_default: false,
    ...overrides,
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT,
    calendar_id: CAL,
    organization_id: ORG_A,
    title: 'Sync',
    start_at: new Date('2027-01-05T14:00:00Z'),
    end_at: new Date('2027-01-05T15:00:00Z'),
    created_by: OTHER,
    status: 'confirmed',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelect.mockReset();
  mockInsert.mockReset();
  mockUpdate.mockReset();
  mockInsert.mockImplementation(() => chain([event({ created_by: CALLER })]));
  mockUpdate.mockImplementation(() => chain([event({ status: 'cancelled' })]));
});

// ---------------------------------------------------------------------------
// Attendees
// ---------------------------------------------------------------------------

describe('createEvent attendees', () => {
  const newEvent = {
    calendar_id: CAL,
    title: 'Sync',
    start_at: '2027-01-05T14:00:00Z',
    end_at: '2027-01-05T15:00:00Z',
  };

  /** The membership lookup the service ran, if any. */
  function membershipLookup() {
    return selectWhereQueries().find(({ sql }) => sql.includes('"organization_memberships"."org_id"'));
  }

  it("refuses an attendee user_id that is not a member of the event's org and writes nothing", async () => {
    mockSelect
      // The target calendar: the caller's own, in org A.
      .mockImplementationOnce(() => chain([calendar({ owner_user_id: CALLER })]))
      // The membership lookup finds no org A membership for the attendee.
      .mockImplementation(() => chain([]));
    const { createEvent } = await import('../src/services/event.service.js');
    await expect(
      createEvent(
        { ...newEvent, attendees: [{ user_id: OUTSIDER, email: 'guest@example.test' }] },
        ORG_A,
        CALLER,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'BAD_REQUEST' });
    const lookup = membershipLookup();
    expect(lookup).toBeDefined();
    expect(paramFor(lookup!, '"organization_memberships"."org_id"')).toBe(ORG_A);
    expect(lookup!.params).toContain(OUTSIDER);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('accepts a same-org attendee after checking membership, and an email-only guest without one', async () => {
    mockSelect
      .mockImplementationOnce(() => chain([calendar({ owner_user_id: CALLER })]))
      .mockImplementation(() => chain([{ user_id: MEMBER }]));
    const { createEvent } = await import('../src/services/event.service.js');
    await createEvent(
      {
        ...newEvent,
        attendees: [
          { user_id: MEMBER, email: 'member@example.test' },
          { email: 'outside-guest@example.test', name: 'Guest' },
        ],
      },
      ORG_A,
      CALLER,
    );
    const lookup = membershipLookup();
    expect(lookup).toBeDefined();
    expect(paramFor(lookup!, '"organization_memberships"."org_id"')).toBe(ORG_A);
    expect(lookup!.params).toContain(MEMBER);
    // The event row, then the attendee rows: both attendees are written.
    expect(mockInsert).toHaveBeenCalledTimes(2);
    const attendeeRows = mockInsert.mock.results[1]!.value.values.mock.calls[0][0];
    expect(attendeeRows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

describe("availability counts only the asked org's events", () => {
  const workingHours = [0, 1, 2, 3, 4, 5, 6].map((d) => ({
    day_of_week: d,
    start_time: '09:00:00',
    end_time: '17:00:00',
    enabled: true,
  }));

  /** The Book events query getAvailability ran. */
  function eventsQuery() {
    return selectWhereQueries().find(({ sql }) => sql.includes('"book_events"."end_at" >='));
  }

  it('reads a member query against the given org only', async () => {
    // Working hours, then Book events (none in org A), then external events.
    mockSelect
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => chain([]))
      .mockImplementation(() => chain([]));
    const { getAvailability } = await import('../src/services/availability.service.js');
    await getAvailability(MEMBER, ORG_A, '2027-01-04T00:00:00.000Z', '2027-01-05T00:00:00.000Z');
    const q = eventsQuery();
    expect(q).toBeDefined();
    expect(paramFor(q!, '"book_events"."organization_id"')).toBe(ORG_A);
    expect(q!.params).not.toContain(ORG_B);
  });

  it("reads public booking slots against the booking page's org", async () => {
    const page = {
      id: 'p1',
      title: 'Intro call',
      duration_minutes: 30,
      owner_user_id: MEMBER,
      organization_id: ORG_B,
      buffer_before_min: 0,
      buffer_after_min: 0,
    };
    mockSelect
      .mockImplementationOnce(() => chain([page]))
      .mockImplementationOnce(() => chain([{ display_name: 'Owner', avatar_url: null }]))
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => chain([]))
      .mockImplementation(() => chain([]));
    const { getPublicSlots } = await import('../src/services/booking-page.service.js');
    await getPublicSlots('intro', '2027-01-04T00:00:00.000Z', '2027-01-05T00:00:00.000Z');
    const q = eventsQuery();
    expect(q).toBeDefined();
    expect(paramFor(q!, '"book_events"."organization_id"')).toBe(ORG_B);
  });

  it('reads the mixed-roster meeting-time finder against the given org', async () => {
    mockSelect
      .mockImplementationOnce(() => chain([{ id: MEMBER, kind: 'human' }]))
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => chain([]))
      .mockImplementation(() => chain([]));
    const { findMeetingTimeForMixedRoster } = await import('../src/services/availability.service.js');
    await findMeetingTimeForMixedRoster({
      organization_id: ORG_A,
      user_ids: [MEMBER],
      duration_minutes: 30,
      window: { since: '2027-01-04T00:00:00.000Z', until: '2027-01-05T00:00:00.000Z' },
    });
    const q = eventsQuery();
    expect(q).toBeDefined();
    expect(paramFor(q!, '"book_events"."organization_id"')).toBe(ORG_A);
  });
});

// ---------------------------------------------------------------------------
// Edit rule
// ---------------------------------------------------------------------------

describe('event writes need the edit rule', () => {
  /**
   * getEvent reads the event, then its attendees; the edit check then reads
   * the event's calendar. Any later select (an RSVP's attendee row) gets
   * `rest`.
   */
  function selectsFor(ev: unknown, cal: unknown[], rest: unknown[] = []) {
    mockSelect
      .mockImplementationOnce(() => chain([ev]))
      .mockImplementationOnce(() => chain([]))
      .mockImplementationOnce(() => chain(cal))
      .mockImplementation(() => chain(rest));
  }

  it("refuses PATCH and DELETE to an attendee who is not the creator or calendar owner, who may still RSVP", async () => {
    const svc = await import('../src/services/event.service.js');
    // The caller can see the event only as an attendee: it was created by
    // another member, on that member's personal calendar.
    const ev = event({ created_by: OTHER });
    const personal = [calendar({ owner_user_id: OTHER, calendar_type: 'personal' })];

    selectsFor(ev, personal);
    await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' })).rejects.toMatchObject({
      statusCode: 403,
    });
    selectsFor(ev, personal);
    await expect(svc.deleteEvent(EVENT, ORG_A, CALLER)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();

    // RSVP: getEvent (event, attendees), then the caller's attendee row.
    const attendeeRow = { id: 'att-1', event_id: EVENT, user_id: CALLER, email: 'c@example.test' };
    mockSelect.mockReset();
    mockSelect
      .mockImplementationOnce(() => chain([ev]))
      .mockImplementationOnce(() => chain([attendeeRow]))
      .mockImplementation(() => chain([attendeeRow]));
    mockUpdate.mockImplementation(() => chain([{ ...attendeeRow, response_status: 'accepted' }]));
    const rsvp = await svc.rsvpEvent(EVENT, ORG_A, CALLER, 'accepted');
    expect(rsvp.response_status).toBe('accepted');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("lets the event's creator edit and cancel it, checked against its calendar in the org", async () => {
    const svc = await import('../src/services/event.service.js');
    const ev = event({ created_by: CALLER });
    const personal = [calendar({ owner_user_id: OTHER, calendar_type: 'personal' })];

    selectsFor(ev, personal);
    await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' });
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    selectsFor(ev, personal);
    await svc.deleteEvent(EVENT, ORG_A, CALLER);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });

  it('lets the calendar owner edit an event another member created on it', async () => {
    const svc = await import('../src/services/event.service.js');
    selectsFor(event({ created_by: OTHER }), [calendar({ owner_user_id: CALLER, calendar_type: 'personal' })]);
    await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' });
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('lets an org admin or owner edit and cancel an event they can see, and not without that standing', async () => {
    const svc = await import('../src/services/event.service.js');
    const ev = event({ created_by: OTHER });
    const personal = [calendar({ owner_user_id: OTHER, calendar_type: 'personal' })];

    selectsFor(ev, personal);
    await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' }, true);
    selectsFor(ev, personal);
    await svc.deleteEvent(EVENT, ORG_A, CALLER, true);
    expect(mockUpdate).toHaveBeenCalledTimes(2);

    selectsFor(ev, personal);
    await expect(svc.deleteEvent(EVENT, ORG_A, CALLER, false)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });

  it('lets any member edit and cancel an event on a shared team calendar', async () => {
    const svc = await import('../src/services/event.service.js');
    const ev = event({ created_by: OTHER });
    const team = [calendar({ owner_user_id: OTHER, calendar_type: 'team' })];

    selectsFor(ev, team);
    await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' });
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    selectsFor(ev, team);
    await svc.deleteEvent(EVENT, ORG_A, CALLER);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });
});
