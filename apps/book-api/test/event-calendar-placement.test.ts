import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// An event lands on the calendar named by calendar_id, and that calendar's
// iCal feed serves it to the calendar's subscribers. So creating an event,
// or moving one, must name a calendar in the caller's org that the caller
// may add events to:
//   - a calendar the caller may manage (its owner, or an org admin or owner,
//     the same rule as editing the calendar);
//   - a shared calendar (team, project, bureau) the caller can see.
// A calendar outside the caller's org is reported as not found; another
// member's personal calendar is refused.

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

const ORG_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const ORG_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const CALLER = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const OTHER = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const CAL = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
const CAL_ORIGINAL = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
const EVENT = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';

const dialect = new PgDialect();

/** A drizzle query chain that resolves to `rows` however it is finished. */
function chain(rows: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  for (const m of ['from', 'where', 'limit', 'orderBy', 'set', 'values', 'offset', 'leftJoin']) {
    obj[m] = vi.fn(() => obj);
  }
  obj.returning = vi.fn(async () => rows);
  return obj;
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
    calendar_id: CAL_ORIGINAL,
    organization_id: ORG_A,
    title: 'Sync',
    start_at: new Date('2027-01-05T14:00:00Z'),
    end_at: new Date('2027-01-05T15:00:00Z'),
    created_by: CALLER,
    ...overrides,
  };
}

const newEvent = {
  calendar_id: CAL,
  title: 'Sync',
  start_at: '2027-01-05T14:00:00Z',
  end_at: '2027-01-05T15:00:00Z',
};

/** The parameters of every WHERE clause the service sent to db.select(). */
function selectWhereParams(): unknown[][] {
  const params: unknown[][] = [];
  for (const result of mockSelect.mock.results) {
    const where = (result.value as any)?.where;
    if (!where?.mock) continue;
    for (const call of where.mock.calls) {
      params.push(dialect.sqlToQuery(call[0]).params);
    }
  }
  return params;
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

/**
 * True when some select looked the calendar up by its id AND the org, both
 * conditions required in one query.
 */
function lookedUpCalendarInOrg(calendarId: string, orgId: string): boolean {
  return selectWhereQueries().some(({ sql, params }) => {
    const m = /^\("book_calendars"\."id" = \$(\d+) and "book_calendars"\."organization_id" = \$(\d+)\)$/.exec(sql);
    return !!m && params[Number(m[1]) - 1] === calendarId && params[Number(m[2]) - 1] === orgId;
  });
}

async function loadService() {
  return import('../src/services/event.service.js');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelect.mockReset();
  mockInsert.mockReset();
  mockUpdate.mockReset();
  mockInsert.mockImplementation(() => chain([event({ calendar_id: CAL })]));
  mockUpdate.mockImplementation(() => chain([event({ calendar_id: CAL })]));
});

describe('createEvent checks the target calendar', () => {
  it("rejects a calendar outside the caller's org as not found and writes nothing", async () => {
    // The calendar exists, but in org B: a lookup scoped to org A finds nothing.
    mockSelect.mockImplementation(() => chain([]));
    const svc = await loadService();
    await expect(svc.createEvent({ ...newEvent }, ORG_A, CALLER)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(selectWhereParams().some((p) => p.includes(ORG_B))).toBe(false);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("refuses another member's personal calendar in the same org", async () => {
    mockSelect.mockImplementation(() => chain([calendar({ owner_user_id: OTHER, calendar_type: 'personal' })]));
    const svc = await loadService();
    await expect(svc.createEvent({ ...newEvent }, ORG_A, CALLER)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("refuses another member's booking calendar in the same org", async () => {
    mockSelect.mockImplementation(() => chain([calendar({ owner_user_id: OTHER, calendar_type: 'booking' })]));
    const svc = await loadService();
    await expect(svc.createEvent({ ...newEvent }, ORG_A, CALLER)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('allows a member to add an event to a shared team calendar they can see', async () => {
    mockSelect.mockImplementation(() => chain([calendar({ owner_user_id: OTHER, calendar_type: 'team' })]));
    const svc = await loadService();
    const created = await svc.createEvent({ ...newEvent }, ORG_A, CALLER);
    expect(created.calendar_id).toBe(CAL);
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it('allows the owner to add an event to their own personal calendar', async () => {
    mockSelect.mockImplementation(() => chain([calendar({ owner_user_id: CALLER, calendar_type: 'personal' })]));
    const svc = await loadService();
    const created = await svc.createEvent({ ...newEvent }, ORG_A, CALLER);
    expect(created.calendar_id).toBe(CAL);
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it('lets an org admin or owner add an event to any calendar in the org, as calendar edits do', async () => {
    mockSelect.mockImplementation(() => chain([calendar({ owner_user_id: OTHER, calendar_type: 'personal' })]));
    const svc = await loadService();
    await svc.createEvent({ ...newEvent }, ORG_A, CALLER, true);
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });
});

describe('updateEvent checks a new target calendar', () => {
  /** getEvent reads the event, then its attendees; the next select is the target calendar. */
  function selectsFor(target: unknown[]) {
    mockSelect
      .mockImplementationOnce(() => chain([event()]))
      .mockImplementationOnce(() => chain([]))
      .mockImplementation(() => chain(target));
  }

  it("refuses moving an event onto a calendar outside the caller's org", async () => {
    selectsFor([]);
    const svc = await loadService();
    await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { calendar_id: CAL })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses moving an event onto another member's personal calendar", async () => {
    selectsFor([calendar({ owner_user_id: OTHER, calendar_type: 'personal' })]);
    const svc = await loadService();
    await expect(svc.updateEvent(EVENT, ORG_A, CALLER, { calendar_id: CAL })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('allows moving an event onto a shared team calendar the caller can see', async () => {
    selectsFor([calendar({ owner_user_id: OTHER, calendar_type: 'team' })]);
    const svc = await loadService();
    const updated = await svc.updateEvent(EVENT, ORG_A, CALLER, { calendar_id: CAL });
    expect(updated.calendar_id).toBe(CAL);
    expect(lookedUpCalendarInOrg(CAL, ORG_A)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("the iCal feed serves only the calendar's own org's events", () => {
  it('reads events by calendar and by the calendar org', async () => {
    const token = { token: 'tok', calendar_id: CAL, user_id: OTHER };
    const feedCalendar = calendar({ organization_id: ORG_B, owner_user_id: OTHER, calendar_type: 'team' });
    const standing = { is_active: true, is_superuser: false, membership_id: 'm', role: 'member' };
    const eventsQuery = chain([]);
    mockSelect
      .mockImplementationOnce(() => chain([token]))
      .mockImplementationOnce(() => chain([feedCalendar]))
      .mockImplementationOnce(() => chain([standing]))
      .mockImplementationOnce(() => eventsQuery);
    const { getIcalFeed } = await import('../src/services/ical.service.js');
    const body = await getIcalFeed('tok');
    expect(body).toContain('BEGIN:VCALENDAR');
    expect(eventsQuery.where).toHaveBeenCalledTimes(1);
    const params = dialect.sqlToQuery(eventsQuery.where.mock.calls[0][0]).params;
    expect(params).toContain(CAL);
    expect(params).toContain(ORG_B);
  });
});
