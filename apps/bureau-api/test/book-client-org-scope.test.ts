import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The Book client tells book-api which org it is acting for on the
// internal event cancel and get calls: cancel carries `org_id` in the JSON
// body, get carries it as the `org_id` query parameter.

vi.mock('../src/env.js', () => ({
  env: {
    BOOK_INTERNAL_URL: 'http://book-api:4012',
    INTERNAL_SERVICE_SECRET: 'x'.repeat(40),
  },
}));

import { cancelBookEvent, getBookEvent } from '../src/services/book-client.service.js';

const ORG = '61616161-6161-4616-8616-616161616161';
const EVENT = '62626262-6262-4626-8626-626262626262';

const eventBody = {
  data: {
    id: EVENT,
    title: 'Lagoon Room: Rescue Planning',
    status: 'confirmed',
    start_at: '2026-01-06T15:00:00.000Z',
    end_at: '2026-01-06T16:00:00.000Z',
    meeting_url: null,
    organization_id: ORG,
    calendar_id: '63636363-6363-4636-8636-636363636363',
  },
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('book client org scope', () => {
  it('cancel sends the org id in the JSON body', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: { id: EVENT, status: 'cancelled' } }), { status: 200 }),
    );

    await cancelBookEvent(EVENT, ORG);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`http://book-api:4012/v1/internal/events/${EVENT}/cancel`);
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ org_id: ORG });
  });

  it('get sends the org id as a query parameter', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(eventBody), { status: 200 }));

    const event = await getBookEvent(EVENT, ORG);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(`/v1/internal/events/${EVENT}`);
    expect(parsed.searchParams.get('org_id')).toBe(ORG);
    expect(init.method).toBe('GET');
    expect(event?.id).toBe(EVENT);
  });
});
