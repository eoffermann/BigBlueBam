import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// PATCH /v1/bookings/:id carries a new title or window to the linked Book
// event through the Book client (updateBookEvent), which calls book-api's
// PATCH /v1/internal/events/:id with the booking's org. The client here is
// the real one; fetch is stubbed, so each test sees the exact request
// book-api receives. A Book failure is logged and the Bureau change still
// succeeds, as for the Book cancel in DELETE.

const ORG = '71717171-7171-4717-8717-717171717171';
const USER = '72727272-7272-4727-8727-727272727272';
const BOOKING = '73737373-7373-4737-8737-737373737373';
const EVENT = '74747474-7474-4747-8747-747474747474';
const ROOM = '75757575-7575-4757-8757-757575757575';

const h = vi.hoisted(() => ({
  existing: null as Record<string, unknown> | null,
  updated: null as Record<string, unknown> | null,
}));

vi.mock('../src/env.js', () => ({
  env: { BOOK_INTERNAL_URL: 'http://book-api:4012', INTERNAL_SERVICE_SECRET: 'x'.repeat(40) },
}));

vi.mock('../src/db/index.js', () => {
  function selectChain() {
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'orderBy']) obj[m] = () => obj;
    obj.then = (resolve: (v: unknown[]) => void) =>
      Promise.resolve(h.existing ? [h.existing] : []).then(resolve);
    return obj;
  }
  return {
    db: {
      select: () => selectChain(),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              h.updated = { ...h.updated, ...patch };
              return [h.updated];
            },
          }),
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

vi.mock('../src/services/booking-queue.service.js', () => ({
  cancelBookingLifecycle: vi.fn(async () => {}),
  rescheduleBookingLifecycle: vi.fn(async () => {}),
  scheduleBookingLifecycle: vi.fn(async () => {}),
}));

import bookingsRoutes from '../src/routes/bookings.routes.js';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { id: EVENT } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  h.existing = {
    id: BOOKING,
    organizer_id: USER,
    starts_at: new Date('2027-01-05T14:00:00.000Z'),
    ends_at: new Date('2027-01-05T15:00:00.000Z'),
    cancelled_at: null,
  };
  h.updated = {
    id: BOOKING,
    org_id: ORG,
    room_id: ROOM,
    book_event_id: EVENT,
    organizer_id: USER,
    title: 'Rescue planning',
    starts_at: new Date('2027-01-05T14:00:00.000Z'),
    ends_at: new Date('2027-01-05T15:00:00.000Z'),
    access: 'open',
    created_at: new Date('2027-01-01T00:00:00.000Z'),
    cancelled_at: null,
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function patch(body: Record<string, unknown>) {
  const app = Fastify();
  await app.register(bookingsRoutes, { prefix: '/v1' });
  const res = await app.inject({ method: 'PATCH', url: `/v1/bookings/${BOOKING}`, payload: body });
  await app.close();
  return res;
}

function bookCalls() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: (init as RequestInit).method,
    secret: ((init as RequestInit).headers as Record<string, string>)['X-Internal-Service-Secret'],
    body: JSON.parse(String((init as RequestInit).body)),
  }));
}

describe('booking PATCH and the Book event', () => {
  it('sends a new window to the Book event with the booking org', async () => {
    const res = await patch({ starts_at: '2027-01-05T16:00:00.000Z', ends_at: '2027-01-05T17:30:00.000Z' });

    expect(res.statusCode).toBe(200);
    expect(bookCalls()).toEqual([
      {
        url: `http://book-api:4012/v1/internal/events/${EVENT}`,
        method: 'PATCH',
        secret: 'x'.repeat(40),
        body: {
          org_id: ORG,
          title: 'Rescue planning',
          starts_at: '2027-01-05T16:00:00.000Z',
          ends_at: '2027-01-05T17:30:00.000Z',
        },
      },
    ]);
  });

  it("sends the booking's whole saved window when only its start changes", async () => {
    // Book judges a lone starts_at against the end it has stored. When that
    // end has drifted from Bureau's (an earlier update that did not reach
    // Book, or an admin's change in Book), a start-only update would be
    // refused or would leave Book with a window Bureau never had.
    h.updated = { ...h.updated, ends_at: new Date('2027-01-05T19:00:00.000Z') };
    h.existing = { ...h.existing, ends_at: new Date('2027-01-05T19:00:00.000Z') };
    const res = await patch({ starts_at: '2027-01-05T18:00:00.000Z' });

    expect(res.statusCode).toBe(200);
    expect(bookCalls().map((c) => c.body)).toEqual([
      {
        org_id: ORG,
        title: 'Rescue planning',
        starts_at: '2027-01-05T18:00:00.000Z',
        ends_at: '2027-01-05T19:00:00.000Z',
      },
    ]);
  });

  it('sends the saved window with a title change, so a reschedule Book missed is repaired', async () => {
    const res = await patch({ title: 'Signal fire drill' });

    expect(res.statusCode).toBe(200);
    expect(bookCalls().map((c) => c.body)).toEqual([
      {
        org_id: ORG,
        title: 'Signal fire drill',
        starts_at: '2027-01-05T14:00:00.000Z',
        ends_at: '2027-01-05T15:00:00.000Z',
      },
    ]);
  });

  it('sends nothing to Book for an access-only change', async () => {
    const res = await patch({ access: 'locked' });

    expect(res.statusCode).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing to Book for a booking with no Book event', async () => {
    h.updated = { ...h.updated, book_event_id: null };
    const res = await patch({ starts_at: '2027-01-05T13:00:00.000Z' });

    expect(res.statusCode).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the Bureau change when Book answers with an error', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{}}', { status: 500 }));
    const res = await patch({ starts_at: '2027-01-05T13:00:00.000Z' });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.starts_at).toBe('2027-01-05T13:00:00.000Z');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the Bureau change when Book is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const res = await patch({ ends_at: '2027-01-05T16:00:00.000Z' });

    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
