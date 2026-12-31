import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// POST /v1/rooms/:id/bookings accepts a caller-supplied book_event_id only
// when Book reports it as a live (not cancelled) event on the org's bureau
// calendar (the org-scoped internal get) and no other active booking in
// the org is anchored to it. Anything else is refused and nothing is
// written.
//
// The database stand-in holds bureau_bookings rows and answers a bookings
// query with the rows that satisfy its where clause: each
// "bureau_bookings"."col" = $n equality and each "col" is null test. A
// query that drops one of those predicates matches more rows.

const ORG = '68686868-6868-4686-8686-686868686868';
const OTHER_ORG = '6c6c6c6c-6c6c-46c6-86c6-6c6c6c6c6c6c';
const USER = '69696969-6969-4696-8696-696969696969';
const ROOM = '6a6a6a6a-6a6a-46a6-86a6-6a6a6a6a6a6a';
const EVENT = '6b6b6b6b-6b6b-46b6-86b6-6b6b6b6b6b6b';

const dialect = new PgDialect();

/** The rows of `rows` that satisfy a bureau_bookings where clause. */
function filterBookings(rows: Record<string, unknown>[], where: unknown): Record<string, unknown>[] {
  if (!where) return rows;
  const { sql, params } = dialect.sqlToQuery(where as SQL);
  const eqs: [string, unknown][] = [];
  for (const m of sql.matchAll(/"bureau_bookings"\."(\w+)" = \$(\d+)/g)) {
    eqs.push([m[1] ?? '', params[Number(m[2]) - 1]]);
  }
  const nulls = [...sql.matchAll(/"bureau_bookings"\."(\w+)" is null/g)].map((m) => m[1] ?? '');
  return rows.filter(
    (r) => eqs.every(([col, val]) => r[col] === val) && nulls.every((col) => r[col] == null),
  );
}

const h = vi.hoisted(() => ({
  bookingRows: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
  insertError: null as unknown,
  getBookEvent: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  createBookEvent: vi.fn(async (..._args: unknown[]) => ({ bookEventId: 'minted', meetingUrl: null })),
  tables: {} as { bookings?: unknown },
}));

vi.mock('../src/env.js', () => ({
  env: { BOOK_INTERNAL_URL: 'http://book-api:4012', INTERNAL_SERVICE_SECRET: 'x'.repeat(40) },
}));

vi.mock('../src/db/index.js', () => {
  function selectChain() {
    let table: unknown;
    let where: unknown;
    const obj: Record<string, unknown> = {};
    for (const m of ['limit', 'orderBy']) obj[m] = () => obj;
    obj.from = (t: unknown) => {
      table = t;
      return obj;
    };
    obj.where = (w: unknown) => {
      where = w;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void) =>
      Promise.resolve(
        table === h.tables.bookings ? filterBookings(h.bookingRows, where) : [],
      ).then(resolve);
    return obj;
  }
  return {
    db: {
      select: () => selectChain(),
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
            if (h.insertError) throw h.insertError;
            h.inserts.push(v);
            return [
              {
                id: 'booking-row',
                ...v,
                starts_at: v.starts_at,
                ends_at: v.ends_at,
                created_at: new Date(),
                cancelled_at: null,
              },
            ];
          },
        }),
      }),
    },
  };
});

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = { id: USER, org_id: ORG, role: 'member', is_superuser: false };
  },
}));

vi.mock('../src/middleware/room-access.js', async (importActual) => {
  const actual = await importActual<typeof import('../src/middleware/room-access.js')>();
  return {
    ...actual,
    loadRoom: vi.fn(async () => ({
      id: ROOM,
      org_id: ORG,
      floor_id: 'floor',
      type: 'meeting',
      privacy_default: 'open',
      capacity: 6,
      owner_id: null,
      archived_at: null,
    })),
  };
});

vi.mock('../src/services/booking-queue.service.js', () => ({
  cancelBookingLifecycle: vi.fn(async () => {}),
  rescheduleBookingLifecycle: vi.fn(async () => {}),
  scheduleBookingLifecycle: vi.fn(async () => {}),
}));

vi.mock('../src/services/book-client.service.js', () => {
  class BookClientError extends Error {
    constructor(
      message: string,
      public readonly kind: 'transport' | 'http',
      public readonly status?: number,
    ) {
      super(message);
    }
  }
  return {
    BookClientError,
    cancelBookEvent: vi.fn(async () => {}),
    createBookEvent: h.createBookEvent,
    getBookEvent: h.getBookEvent,
  };
});

import bookingsRoutes from '../src/routes/bookings.routes.js';
import { bureauBookings } from '../src/db/schema/bureau.js';
import { BookClientError } from '../src/services/book-client.service.js';
import { scheduleBookingLifecycle } from '../src/services/booking-queue.service.js';

/** A postgres-js style unique_violation on the named index. */
function uniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint_name: constraint,
  });
}

h.tables.bookings = bureauBookings;

const bureauEvent = {
  id: EVENT,
  title: 'Lagoon Room: Rescue Planning',
  status: 'confirmed',
  start_at: '2026-01-06T15:00:00.000Z',
  end_at: '2026-01-06T16:00:00.000Z',
  meeting_url: null,
  organization_id: ORG,
  calendar_id: 'bureau-calendar',
};

async function createBooking(body: Record<string, unknown>) {
  const app = Fastify();
  await app.register(bookingsRoutes, { prefix: '/v1' });
  const res = await app.inject({
    method: 'POST',
    url: `/v1/rooms/${ROOM}/bookings`,
    payload: {
      title: 'Rescue Planning',
      starts_at: '2026-01-06T15:00:00.000Z',
      ends_at: '2026-01-06T16:00:00.000Z',
      ...body,
    },
  });
  await app.close();
  return res;
}

beforeEach(() => {
  h.bookingRows = [];
  h.inserts = [];
  h.insertError = null;
  vi.mocked(scheduleBookingLifecycle).mockClear();
  h.getBookEvent.mockReset();
  h.getBookEvent.mockResolvedValue(null);
  h.createBookEvent.mockClear();
});

describe('booking create with a supplied book_event_id', () => {
  it('refuses an id Book does not report as a bureau event in the org', async () => {
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      { field: 'book_event_id', issue: 'not_a_bureau_event' },
    ]);
    expect(h.getBookEvent).toHaveBeenCalledWith(EVENT, ORG);
    expect(h.inserts).toHaveLength(0);
  });

  it('refuses an id another active booking in the org is anchored to', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    h.bookingRows = [
      { id: 'other-booking', org_id: ORG, book_event_id: EVENT, cancelled_at: null },
    ];
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(400);
    expect(h.inserts).toHaveLength(0);
  });

  it('anchors to an event whose earlier booking was cancelled', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    h.bookingRows = [
      {
        id: 'earlier-booking',
        org_id: ORG,
        book_event_id: EVENT,
        cancelled_at: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(201);
    expect(h.inserts).toHaveLength(1);
    expect(h.inserts[0]?.book_event_id).toBe(EVENT);
  });

  it('anchors to an event when only a booking in another org uses the same id', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    h.bookingRows = [
      { id: 'other-org-booking', org_id: OTHER_ORG, book_event_id: EVENT, cancelled_at: null },
    ];
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(201);
    expect(h.inserts).toHaveLength(1);
  });

  it('refuses a Book event that is cancelled', async () => {
    h.getBookEvent.mockResolvedValue({ ...bureauEvent, status: 'cancelled' });
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      { field: 'book_event_id', issue: 'not_a_bureau_event' },
    ]);
    expect(h.inserts).toHaveLength(0);
  });

  it('refuses the booking when Book cannot be reached to check the id', async () => {
    h.getBookEvent.mockRejectedValue(new BookClientError('down', 'transport'));
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('BOOK_UNAVAILABLE');
    expect(h.inserts).toHaveLength(0);
  });

  it('refuses the id when a concurrent create anchored it between the check and the insert', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    h.insertError = uniqueViolation('bureau_bookings_active_book_event_uidx');
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      { field: 'book_event_id', issue: 'not_a_bureau_event' },
    ]);
    expect(h.inserts).toHaveLength(0);
    expect(scheduleBookingLifecycle).not.toHaveBeenCalled();
  });

  it('does not report another unique violation as an unavailable anchor', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    h.insertError = uniqueViolation('bureau_bookings_pkey');
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(500);
    expect(h.inserts).toHaveLength(0);
    expect(scheduleBookingLifecycle).not.toHaveBeenCalled();
  });

  it('anchors to a verified bureau event without minting a new one', async () => {
    h.getBookEvent.mockResolvedValue(bureauEvent);
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(201);
    expect(h.getBookEvent).toHaveBeenCalledWith(EVENT, ORG);
    expect(h.createBookEvent).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(1);
    expect(h.inserts[0]?.book_event_id).toBe(EVENT);
  });
});
