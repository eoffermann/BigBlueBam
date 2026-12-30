// ICS feed connections are fetched server-side (on demand and by the hourly
// sync), so the feed URL must be a public internet host. Internal
// destinations are refused at create time and are never fetched; public
// feeds (including webcal://) still work, the size cap applies while
// streaming, and failures do not echo the upstream status.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  },
}));

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4012,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/lib/secret-box.js', () => ({
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string | null) => (v == null ? v : v.replace(/^enc:/, '')),
}));

import { createIcsConnection } from '../src/services/external-sync.service.js';
import { IcsCalendarProvider } from '../src/services/calendar-providers/ics-provider.js';

const USER = '88888888-8888-8888-8888-888888888888';
const ORG = '11111111-1111-1111-1111-111111111111';

const INTERNAL_FEEDS = [
  'http://minio:9000/x',
  'http://api:4000/health',
  'http://127.0.0.1:6379/',
  'http://10.0.0.5/feed.ics',
  'http://169.254.169.254/latest/meta-data/iam/',
  'webcal://voice-agent:4003/cal.ics',
];

const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';

function mockInsertReturning() {
  const values = vi.fn((v: Record<string, unknown>) => ({
    returning: vi.fn().mockResolvedValue([
      {
        id: 'conn-1',
        user_id: USER,
        provider: 'ics',
        name: null,
        calendar_id: null,
        external_calendar_id: 'x',
        sync_direction: 'inbound',
        sync_status: 'pending',
        sync_error: null,
        last_sync_at: null,
        last_sync_event_count: 0,
        feed_url: v.feed_url,
        access_token: null,
        refresh_token: null,
        created_at: new Date(),
        updated_at: new Date(),
      },
    ]),
  }));
  mockDb.insert.mockReturnValue({ values });
  return values;
}

function ctx(feedUrl: string) {
  return { provider: 'ics', feedUrl, accessToken: null, refreshToken: null, externalCalendarId: 'x' } as never;
}

describe('ICS feed destinations', () => {
  const realFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchSpy = vi.fn(async () => new Response(ICS, { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  for (const feed of INTERNAL_FEEDS) {
    it(`createIcsConnection refuses ${feed}`, async () => {
      const values = mockInsertReturning();
      await expect(createIcsConnection(USER, ORG, { feed_url: feed })).rejects.toThrow();
      expect(values).not.toHaveBeenCalled();
    });

    it(`IcsCalendarProvider does not fetch ${feed}`, async () => {
      await new IcsCalendarProvider().fetchEvents(ctx(feed), new Date(0), new Date()).catch(() => undefined);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it('createIcsConnection stores a public feed, including webcal://', async () => {
    const values = mockInsertReturning();
    await createIcsConnection(USER, ORG, { feed_url: 'webcal://calendar.example.org/team.ics' });
    expect(values).toHaveBeenCalledTimes(1);
    expect(values.mock.calls[0]![0]).toMatchObject({ external_calendar_id: 'calendar.example.org' });
  });

  it('fetches and parses a public feed', async () => {
    const events = await new IcsCalendarProvider().fetchEvents(ctx('https://93.184.216.34/team.ics'), new Date(0), new Date());
    expect(Array.isArray(events)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).redirect).toBe('manual');
  });

  it('does not follow a redirect to an internal host', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      new Response(null, { status: 302, headers: { location: 'http://minio:9000/' } }),
    );
    await expect(
      new IcsCalendarProvider().fetchEvents(ctx('https://93.184.216.34/team.ics'), new Date(0), new Date()),
    ).rejects.toThrow('Feed URL is not an allowed destination');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports a fixed message instead of the upstream status', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response('nope', { status: 403 }));
    await expect(
      new IcsCalendarProvider().fetchEvents(ctx('https://93.184.216.34/team.ics'), new Date(0), new Date()),
    ).rejects.toThrow(/^Feed could not be fetched$/);
  });

  describe('operator exemptions', () => {
    const VARS = [
      'BBB_OUTBOUND_ALLOWED_HOSTS',
      'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
      'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
      'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
    ];
    afterEach(() => {
      for (const v of VARS) delete process.env[v];
    });

    it('a host exempted for LLM or webhook use is still refused as a feed', async () => {
      process.env.BBB_OUTBOUND_ALLOWED_HOSTS = 'minio,ollama';
      process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'minio,ollama';
      process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'minio,ollama';
      const values = mockInsertReturning();
      await expect(createIcsConnection(USER, ORG, { feed_url: 'http://ollama:11434/api/tags' })).rejects.toThrow(
        /not an allowed destination/,
      );
      expect(values).not.toHaveBeenCalled();
      await new IcsCalendarProvider()
        .fetchEvents(ctx('http://minio:9000/gilligan-feeds/x.ics'), new Date(0), new Date())
        .catch(() => undefined);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('a feed under an operator-listed ICS URL prefix is stored and fetched', async () => {
      process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'http://minio:9000/gilligan-feeds/';
      const feed = 'http://minio:9000/gilligan-feeds/rescue-watch-rota.ics';
      const values = mockInsertReturning();
      await createIcsConnection(USER, ORG, { feed_url: feed });
      expect(values).toHaveBeenCalledTimes(1);
      await new IcsCalendarProvider().fetchEvents(ctx(feed), new Date(0), new Date());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]![0]).toBe(feed);
    });

    it('a feed outside the operator-listed ICS URL prefix is refused', async () => {
      process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'http://minio:9000/gilligan-feeds/';
      const values = mockInsertReturning();
      await expect(createIcsConnection(USER, ORG, { feed_url: 'http://minio:9000/bigbluebam-uploads/x' })).rejects.toThrow(
        /not an allowed destination/,
      );
      expect(values).not.toHaveBeenCalled();
      fetchSpy.mockImplementationOnce(async () =>
        new Response(null, { status: 302, headers: { location: 'http://minio:9000/bigbluebam-uploads/x' } }),
      );
      await expect(
        new IcsCalendarProvider().fetchEvents(ctx('http://minio:9000/gilligan-feeds/r.ics'), new Date(0), new Date()),
      ).rejects.toThrow('Feed URL is not an allowed destination');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('stops reading a feed larger than the cap', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response('B'.repeat(5 * 1024 * 1024 + 10), { status: 200 }));
    await expect(
      new IcsCalendarProvider().fetchEvents(ctx('https://93.184.216.34/team.ics'), new Date(0), new Date()),
    ).rejects.toThrow(/Feed too large/);
  });
});
