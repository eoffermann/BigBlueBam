import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Three rules about who an event involves and who may change it:
//   - An attendee named by user_id must be a member of the event's org.
//     An attendee given only by email is an external guest.
//   - Free/busy time counts the Book events a user created or attends in
//     every org the user is a member of, and none in an org the user is not
//     in, whichever org is asking.
//   - Changing or cancelling an event needs the edit rule
//     (calendar.service.ts mayEditEvent): the event's creator, the
//     calendar's owner, an org admin or owner, or any member on a shared
//     team or project calendar. On the bureau calendar of room bookings
//     only the creator (the organizer) or an org admin or owner may, the
//     organizer only its title, description and location (cancelling stays
//     open to them), and only an org admin or owner may add events to it.
//     An attendee who is none of these may still RSVP.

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

describe("availability counts the user's events in the orgs the user belongs to", () => {
  const ORG_C = 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4';
  const WINDOW = { since: '2027-01-04T00:00:00.000Z', until: '2027-01-05T00:00:00.000Z' };

  const workingHours = [0, 1, 2, 3, 4, 5, 6].map((d) => ({
    day_of_week: d,
    start_time: '09:00:00',
    end_time: '17:00:00',
    enabled: true,
  }));

  /** MEMBER belongs to org A (the asking org) and org C, not org B. */
  const memberships = new Map([[MEMBER, new Set([ORG_A, ORG_C])]]);

  /** Book events MEMBER created or attends. */
  const IN_NON_MEMBER_ORG = { start: '2027-01-04T10:00:00.000Z', end: '2027-01-04T11:00:00.000Z' };
  const IN_OTHER_MEMBER_ORG = { start: '2027-01-04T13:00:00.000Z', end: '2027-01-04T14:00:00.000Z' };
  const userEvents = [
    // A row in an org MEMBER is not in (an attendee row written before the
    // attendee check existed).
    { organization_id: ORG_B, ...IN_NON_MEMBER_ORG },
    // MEMBER's real meeting in their other org.
    { organization_id: ORG_C, ...IN_OTHER_MEMBER_ORG },
  ];

  /**
   * Stands in for Postgres on the Book events query: applies the org part
   * of its WHERE clause to userEvents. It understands the two forms that
   * condition can take: a membership test on the checked user's orgs, or a
   * fixed org id.
   */
  function eventsQueryChain() {
    const c = chain([]);
    c.where = vi.fn((cond: unknown) => {
      const { sql, params } = dialect.sqlToQuery(cond as any);
      let rows = userEvents;
      const member =
        /om_member\.user_id = \$(\d+) and om_member\.org_id = "book_events"\."organization_id"/.exec(sql);
      const fixed = /"book_events"\."organization_id" = \$(\d+)/.exec(sql);
      if (member) {
        const orgs = memberships.get(params[Number(member[1]) - 1] as string) ?? new Set<string>();
        rows = rows.filter((e) => orgs.has(e.organization_id));
      } else if (fixed) {
        rows = rows.filter((e) => e.organization_id === params[Number(fixed[1]) - 1]);
      }
      return chain(
        rows.map((e) => ({ start_at: new Date(e.start), end_at: new Date(e.end), visibility: 'busy' })),
      );
    });
    return c;
  }

  /** True when some free slot overlaps the interval. */
  function freeDuring(slots: Array<{ start: string; end: string }>, interval: { start: string; end: string }) {
    const s = new Date(interval.start).getTime();
    const e = new Date(interval.end).getTime();
    return slots.some((slot) => new Date(slot.start).getTime() < e && new Date(slot.end).getTime() > s);
  }

  /** getPublicSlots: the page, its owner, then the owner's working hours, Book events, external events. */
  async function publicSlots() {
    const page = {
      id: 'p1',
      title: 'Intro call',
      duration_minutes: 30,
      owner_user_id: MEMBER,
      organization_id: ORG_A,
      buffer_before_min: 0,
      buffer_after_min: 0,
    };
    mockSelect
      .mockImplementationOnce(() => chain([page]))
      .mockImplementationOnce(() => chain([{ display_name: 'Owner', avatar_url: null }]))
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => eventsQueryChain())
      .mockImplementation(() => chain([]));
    const { getPublicSlots } = await import('../src/services/booking-page.service.js');
    const { data } = await getPublicSlots('intro', WINDOW.since, WINDOW.until);
    return data.map((s) => ({ start: s.start_at, end: s.end_at }));
  }

  it("ignores an event in an org the user is not a member of (public booking slots)", async () => {
    expect(freeDuring(await publicSlots(), IN_NON_MEMBER_ORG)).toBe(true);
  });

  it('still blocks time for an event in another org the user is a member of (public booking slots)', async () => {
    expect(freeDuring(await publicSlots(), IN_OTHER_MEMBER_ORG)).toBe(false);
  });

  it('applies the same rule to member and team availability', async () => {
    mockSelect
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => eventsQueryChain())
      .mockImplementation(() => chain([]));
    const { getTeamAvailability } = await import('../src/services/availability.service.js');
    const result = await getTeamAvailability([MEMBER], WINDOW.since, WINDOW.until);
    const slots = result[MEMBER]!;
    expect(freeDuring(slots, IN_NON_MEMBER_ORG)).toBe(true);
    expect(freeDuring(slots, IN_OTHER_MEMBER_ORG)).toBe(false);
  });

  it('applies the same rule to the mixed-roster meeting-time finder', async () => {
    mockSelect
      .mockImplementationOnce(() => chain([{ id: MEMBER, kind: 'human' }]))
      .mockImplementationOnce(() => chain(workingHours))
      .mockImplementationOnce(() => eventsQueryChain())
      .mockImplementation(() => chain([]));
    const { findMeetingTimeForMixedRoster } = await import('../src/services/availability.service.js');
    const { slots } = await findMeetingTimeForMixedRoster({
      user_ids: [MEMBER],
      duration_minutes: 30,
      window: WINDOW,
    });
    // The finder offers one meeting-length slot at the start of each free
    // window. A counted 10:00-11:00 event would open a window at 11:00; the
    // counted 13:00-14:00 event opens one at 14:00.
    const starts = slots.map((s) => new Date(s.start).toISOString());
    expect(starts).not.toContain(IN_NON_MEMBER_ORG.end);
    expect(starts).toContain(IN_OTHER_MEMBER_ORG.end);
    expect(freeDuring(slots, IN_OTHER_MEMBER_ORG)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Edit rule
// ---------------------------------------------------------------------------

describe('event writes need the edit rule', () => {
  /**
   * getEvent reads the event, then its attendees; the edit check then reads
   * the event's calendar, answered with only the fields that select names,
   * as a database would. Any later select (an RSVP's attendee row) gets
   * `rest`.
   */
  function selectsFor(ev: unknown, cal: Array<Record<string, unknown>>, rest: unknown[] = []) {
    mockSelect
      .mockImplementationOnce(() => chain([ev]))
      .mockImplementationOnce(() => chain([]))
      .mockImplementationOnce((fields?: Record<string, unknown>) =>
        chain(fields ? cal.map((r) => Object.fromEntries(Object.keys(fields).map((k) => [k, r[k]]))) : cal),
      )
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

  it("when the event's calendar is not found in the org, lets only the creator or an org admin or owner edit", async () => {
    const svc = await import('../src/services/event.service.js');
    const ev = event({ created_by: OTHER });

    selectsFor(ev, []);
    await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' })).rejects.toMatchObject({
      statusCode: 403,
    });
    selectsFor(ev, []);
    await expect(svc.deleteEvent(EVENT, ORG_A, CALLER)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();

    selectsFor(ev, []);
    await svc.deleteEvent(EVENT, ORG_A, CALLER, true);
    selectsFor(event({ created_by: CALLER }), []);
    await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' });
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

  // The bureau calendar holds Bureau's room bookings. Bureau writes them
  // through POST /internal/events; its owner_user_id is whoever booked first.
  describe('on the bureau calendar of room bookings', () => {
    const OTHER_CAL = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4';
    const refusal = { statusCode: 403, message: expect.stringMatching(/managed in Bureau/) };
    const newEvent = {
      calendar_id: CAL,
      title: 'Room booking',
      start_at: '2027-01-05T14:00:00Z',
      end_at: '2027-01-05T15:00:00Z',
    };

    function bureau(owner: string = MEMBER) {
      return [calendar({ owner_user_id: owner, calendar_type: 'bureau', name: 'Bureau Bookings' })];
    }

    it('refuses PATCH and DELETE to a member who did not organize the booking, lets the organizer PATCH but not DELETE, and lets an org admin or owner do both', async () => {
      const svc = await import('../src/services/event.service.js');
      const ev = event({ created_by: OTHER });

      selectsFor(ev, bureau());
      await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' })).rejects.toMatchObject(refusal);
      selectsFor(ev, bureau());
      await expect(svc.deleteEvent(EVENT, ORG_A, CALLER)).rejects.toMatchObject(refusal);
      expect(mockUpdate).not.toHaveBeenCalled();

      // The booking's organizer.
      selectsFor(ev, bureau());
      await svc.updateEvent(EVENT, ORG_A, OTHER, { title: 'Changed' });
      expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
      selectsFor(ev, bureau());
      await expect(svc.deleteEvent(EVENT, ORG_A, OTHER)).rejects.toMatchObject(refusal);
      expect(mockUpdate).toHaveBeenCalledTimes(1);

      // An org admin or owner who did not organize it.
      selectsFor(ev, bureau());
      await svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' }, true);
      selectsFor(ev, bureau());
      await svc.deleteEvent(EVENT, ORG_A, CALLER, true);
      expect(mockUpdate).toHaveBeenCalledTimes(3);
    });

    it("gives the bureau calendar's owner row no standing over bookings another member organized", async () => {
      const svc = await import('../src/services/event.service.js');
      const ev = event({ created_by: OTHER });

      selectsFor(ev, bureau(CALLER));
      await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { title: 'Changed' })).rejects.toMatchObject(refusal);
      selectsFor(ev, bureau(CALLER));
      await expect(svc.deleteEvent(EVENT, ORG_A, CALLER)).rejects.toMatchObject(refusal);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('refuses a member creating an event on it or moving one onto it, while an org admin may, and a member may still create on a team calendar', async () => {
      const svc = await import('../src/services/event.service.js');

      mockSelect.mockImplementationOnce(() => chain(bureau())).mockImplementation(() => chain([]));
      await expect(svc.createEvent(newEvent, ORG_A, CALLER)).rejects.toMatchObject(refusal);
      mockSelect.mockReset();
      mockSelect.mockImplementationOnce(() => chain(bureau(CALLER))).mockImplementation(() => chain([]));
      await expect(svc.createEvent(newEvent, ORG_A, CALLER)).rejects.toMatchObject(refusal);
      expect(mockInsert).not.toHaveBeenCalled();

      // Moving the caller's own event from their personal calendar onto it.
      mockSelect.mockReset();
      selectsFor(event({ created_by: CALLER }), [calendar({ owner_user_id: CALLER })], bureau());
      await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { calendar_id: OTHER_CAL })).rejects.toMatchObject(refusal);
      expect(mockUpdate).not.toHaveBeenCalled();

      mockSelect.mockReset();
      mockSelect.mockImplementationOnce(() => chain(bureau())).mockImplementation(() => chain([]));
      await svc.createEvent(newEvent, ORG_A, CALLER, true);
      expect(mockInsert).toHaveBeenCalledTimes(1);

      mockSelect.mockReset();
      mockSelect
        .mockImplementationOnce(() => chain([calendar({ owner_user_id: OTHER, calendar_type: 'team' })]))
        .mockImplementation(() => chain([]));
      await svc.createEvent(newEvent, ORG_A, CALLER);
      expect(mockInsert).toHaveBeenCalledTimes(2);
    });

    it("refuses the organizer changing a booking's start time, and lets them change its title while resending its stored times", async () => {
      const svc = await import('../src/services/event.service.js');
      const ev = event({ created_by: CALLER });

      selectsFor(ev, bureau());
      await expect(
        svc.updateEvent(EVENT, ORG_A, CALLER, { start_at: '2027-01-05T13:00:00Z' }),
      ).rejects.toMatchObject(refusal);
      expect(mockUpdate).not.toHaveBeenCalled();

      selectsFor(ev, bureau());
      await svc.updateEvent(EVENT, ORG_A, CALLER, {
        title: 'Design review',
        start_at: '2027-01-05T14:00:00.000Z',
        end_at: '2027-01-05T15:00:00.000Z',
      });
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    it('refuses the organizer setting a cancelled booking back to confirmed, and lets an org admin change its time', async () => {
      const svc = await import('../src/services/event.service.js');

      selectsFor(event({ created_by: CALLER, status: 'cancelled' }), bureau());
      await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { status: 'confirmed' })).rejects.toMatchObject(refusal);
      expect(mockUpdate).not.toHaveBeenCalled();

      selectsFor(event({ created_by: OTHER }), bureau());
      await svc.updateEvent(
        EVENT,
        ORG_A,
        CALLER,
        { start_at: '2027-01-05T13:00:00Z', end_at: '2027-01-05T14:00:00Z' },
        true,
      );
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    it("refuses the organizer cancelling a booking with the Bureau message, and lets them cancel a team-calendar event and change its time", async () => {
      const svc = await import('../src/services/event.service.js');

      selectsFor(event({ created_by: CALLER }), bureau());
      await expect(svc.deleteEvent(EVENT, ORG_A, CALLER)).rejects.toMatchObject({
        statusCode: 403,
        message: 'Room bookings are managed in Bureau. Change or cancel the booking there.',
      });
      expect(mockUpdate).not.toHaveBeenCalled();

      selectsFor(event({ created_by: CALLER }), [calendar({ owner_user_id: OTHER, calendar_type: 'team' })]);
      await svc.deleteEvent(EVENT, ORG_A, CALLER);
      selectsFor(event({ created_by: CALLER }), [calendar({ owner_user_id: OTHER, calendar_type: 'team' })]);
      await svc.updateEvent(EVENT, ORG_A, CALLER, { start_at: '2027-01-05T13:00:00Z' });
      expect(mockUpdate).toHaveBeenCalledTimes(2);
    });

    it('lets an org admin or owner cancel a booking they did not organize', async () => {
      const svc = await import('../src/services/event.service.js');

      selectsFor(event({ created_by: OTHER }), bureau());
      const cancelled = await svc.deleteEvent(EVENT, ORG_A, CALLER, true);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(cancelled).toBeTruthy();
    });
  });
});
