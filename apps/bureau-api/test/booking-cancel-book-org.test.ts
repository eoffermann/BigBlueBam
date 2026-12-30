import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// DELETE /v1/bookings/:id cancels the linked Book event and names the
// booking's own org, read from the booking row it already loaded.

const ORG = '64646464-6464-4646-8646-646464646464';
const USER = '65656565-6565-4656-8656-656565656565';
const BOOKING = '66666666-6666-4666-8666-666666666666';
const EVENT = '67676767-6767-4676-8676-676767676767';

const h = vi.hoisted(() => ({
  bookingRow: null as Record<string, unknown> | null,
  cancelBookEvent: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock('../src/env.js', () => ({
  env: { BOOK_INTERNAL_URL: 'http://book-api:4012', INTERNAL_SERVICE_SECRET: 'x'.repeat(40) },
}));

vi.mock('../src/db/index.js', () => {
  function selectChain() {
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'orderBy']) obj[m] = () => obj;
    obj.then = (resolve: (v: unknown[]) => void) =>
      Promise.resolve(h.bookingRow ? [h.bookingRow] : []).then(resolve);
    return obj;
  }
  return {
    db: {
      select: () => selectChain(),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: BOOKING, cancelled_at: new Date() }],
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

vi.mock('../src/services/book-client.service.js', () => ({
  BookClientError: class BookClientError extends Error {},
  cancelBookEvent: h.cancelBookEvent,
  createBookEvent: vi.fn(),
  getBookEvent: vi.fn(),
}));

import bookingsRoutes from '../src/routes/bookings.routes.js';

beforeEach(() => {
  h.cancelBookEvent.mockClear();
  h.bookingRow = {
    id: BOOKING,
    org_id: ORG,
    organizer_id: USER,
    cancelled_at: null,
    book_event_id: EVENT,
  };
});

describe('booking cancel Book event org', () => {
  it('passes the booking org to the Book cancel call', async () => {
    const app = Fastify();
    await app.register(bookingsRoutes, { prefix: '/v1' });
    const res = await app.inject({ method: 'DELETE', url: `/v1/bookings/${BOOKING}` });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(h.cancelBookEvent).toHaveBeenCalledTimes(1);
    expect(h.cancelBookEvent).toHaveBeenCalledWith(EVENT, ORG);
  });
});
