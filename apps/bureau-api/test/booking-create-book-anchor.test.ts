import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// POST /v1/rooms/:id/bookings accepts a caller-supplied book_event_id only
// when Book reports it as an event on the org's bureau calendar (the
// org-scoped internal get) and no other active booking in the org is
// anchored to it. Anything else is refused and nothing is written.

const ORG = '68686868-6868-4686-8686-686868686868';
const USER = '69696969-6969-4696-8696-696969696969';
const ROOM = '6a6a6a6a-6a6a-46a6-86a6-6a6a6a6a6a6a';
const EVENT = '6b6b6b6b-6b6b-46b6-86b6-6b6b6b6b6b6b';

const h = vi.hoisted(() => ({
  anchoredRows: [] as unknown[],
  inserts: [] as Record<string, unknown>[],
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
    const obj: Record<string, unknown> = {};
    for (const m of ['where', 'limit', 'orderBy']) obj[m] = () => obj;
    obj.from = (t: unknown) => {
      table = t;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void) =>
      Promise.resolve(table === h.tables.bookings ? h.anchoredRows : []).then(resolve);
    return obj;
  }
  return {
    db: {
      select: () => selectChain(),
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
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
  h.anchoredRows = [];
  h.inserts = [];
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
    h.anchoredRows = [{ id: 'other-booking' }];
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(400);
    expect(h.inserts).toHaveLength(0);
  });

  it('refuses the booking when Book cannot be reached to check the id', async () => {
    h.getBookEvent.mockRejectedValue(new BookClientError('down', 'transport'));
    const res = await createBooking({ book_event_id: EVENT });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('BOOK_UNAVAILABLE');
    expect(h.inserts).toHaveLength(0);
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
