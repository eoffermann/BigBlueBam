import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// A public booking lands on the booking page owner's default calendar. An
// owner who belongs to several orgs has a default calendar in each, so the
// lookup must pick the one in the booking page's org: the booking is an
// event of that org, and its calendar's iCal feed and conflict check are
// that org's.

const { mockSelect, mockTransaction } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, transaction: mockTransaction },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' },
}));

const PAGE_ORG = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const OTHER_ORG = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const OWNER = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const PAGE = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
const CAL_PAGE_ORG = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';
const CAL_OTHER_ORG = 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2';

const dialect = new PgDialect();

/** A drizzle query chain that resolves to `rows` however it is finished. */
function chain(rows: unknown[] | ((where: unknown) => unknown[])) {
  const obj: any = {};
  let whereArg: unknown;
  const result = () => (typeof rows === 'function' ? rows(whereArg) : rows);
  obj.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result()).then(resolve, reject);
  for (const m of ['from', 'orderBy', 'set', 'offset', 'for']) {
    obj[m] = vi.fn(() => obj);
  }
  obj.where = vi.fn((w: unknown) => {
    whereArg = w;
    return obj;
  });
  obj.limit = vi.fn(async () => result());
  obj.values = vi.fn(() => obj);
  obj.returning = vi.fn(async () => [obj.values.mock.calls[0]?.[0]]);
  return obj;
}

const page = {
  id: PAGE,
  title: 'Intro Call',
  description: null,
  duration_minutes: 30,
  color: '#3b82f6',
  logo_url: null,
  owner_user_id: OWNER,
  organization_id: PAGE_ORG,
  buffer_before_min: 0,
  buffer_after_min: 0,
  max_advance_days: 60,
  min_notice_hours: 0,
  auto_create_bond_contact: false,
  auto_create_bam_task: false,
  bam_project_id: null,
};

// The owner's default calendars, one per org. The other org's comes first,
// as an unordered lookup may return it.
const ownerDefaultCalendars = [
  { id: CAL_OTHER_ORG, organization_id: OTHER_ORG, owner_user_id: OWNER, is_default: true },
  { id: CAL_PAGE_ORG, organization_id: PAGE_ORG, owner_user_id: OWNER, is_default: true },
];

/** Rows of ownerDefaultCalendars that a WHERE clause's org condition keeps. */
function calendarsMatching(where: unknown) {
  const query = dialect.sqlToQuery(where as any);
  const org = /"organization_id" = \$(\d+)/.exec(query.sql);
  if (!org) return ownerDefaultCalendars;
  const orgId = query.params[Number(org[1]) - 1];
  return ownerDefaultCalendars.filter((c) => c.organization_id === orgId);
}

let insertedEvents: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  mockSelect.mockReset();
  insertedEvents = [];
  mockSelect
    .mockImplementationOnce(() => chain([page]))
    .mockImplementationOnce(() => chain([{ display_name: 'Owner', avatar_url: null }]))
    .mockImplementation(() => chain(calendarsMatching));
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
    const tx = {
      select: vi.fn(() => chain([])),
      insert: vi.fn(() => {
        const c = chain([]);
        c.values = vi.fn((v: Record<string, unknown>) => {
          insertedEvents.push(v);
          return c;
        });
        c.returning = vi.fn(async () => [insertedEvents[insertedEvents.length - 1]]);
        return c;
      }),
    };
    return fn(tx);
  });
});

describe('bookSlot picks the owner calendar in the booking page org', () => {
  it("puts the booking on the owner's default calendar in the page's org", async () => {
    const { bookSlot } = await import('../src/services/booking-page.service.js');
    const event = await bookSlot('intro-call', '2027-01-05T14:00:00Z', 'Guest', 'guest@example.com');
    expect(insertedEvents).toHaveLength(1);
    expect(insertedEvents[0]!.calendar_id).toBe(CAL_PAGE_ORG);
    expect(insertedEvents[0]!.organization_id).toBe(PAGE_ORG);
    expect(event.calendar_id).toBe(CAL_PAGE_ORG);
  });

  it('refuses the booking when the owner has no default calendar in the page org', async () => {
    mockSelect.mockReset();
    mockSelect
      .mockImplementationOnce(() => chain([page]))
      .mockImplementationOnce(() => chain([{ display_name: 'Owner', avatar_url: null }]))
      .mockImplementation(() =>
        chain((where) => calendarsMatching(where).filter((c) => c.organization_id !== PAGE_ORG)),
      );
    const { bookSlot } = await import('../src/services/booking-page.service.js');
    await expect(
      bookSlot('intro-call', '2027-01-05T14:00:00Z', 'Guest', 'guest@example.com'),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(insertedEvents).toHaveLength(0);
  });
});
