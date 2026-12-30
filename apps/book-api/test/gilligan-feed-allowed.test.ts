// The GILLIGAN seed (scripts/seed-gilligan/book-connections.mjs) hosts its
// "Rescue Watch Rota" ICS feed on the stack's MinIO and subscribes the
// Skipper to it. book-api must accept that exact feed URL under the
// docker-compose.yml default for BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES,
// both when the connection is created and on every sync, while other paths
// on the same host stay refused.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockDb } = vi.hoisted(() => ({
  mockDb: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn() },
}));

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), PUBLIC_URL: 'http://localhost' },
}));
vi.mock('../src/lib/secret-box.js', () => ({
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string | null) => (v == null ? v : v.replace(/^enc:/, '')),
}));

import { createIcsConnection } from '../src/services/external-sync.service.js';
import { IcsCalendarProvider } from '../src/services/calendar-providers/ics-provider.js';

const ROOT = resolve(__dirname, '../../..');

function match(text: string, re: RegExp, what: string): string {
  const m = re.exec(text);
  if (!m?.[1]) throw new Error(`could not find ${what}`);
  return m[1];
}

const compose = readFileSync(resolve(ROOT, 'docker-compose.yml'), 'utf8');
const seeder = readFileSync(resolve(ROOT, 'scripts/seed-gilligan/book-connections.mjs'), 'utf8');

const COMPOSE_DEFAULT = match(
  compose,
  /BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES=\$\{BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES-([^}]*)\}/,
  'the book-api ICS prefix default in docker-compose.yml',
);
const SEED_FEED_URL = `${match(seeder, /S3_ENDPOINT \|\| '([^']+)'/, 'the seeder S3 endpoint').replace(/\/$/, '')}/${match(
  seeder,
  /FEED_BUCKET = '([^']+)'/,
  'the seeder bucket',
)}/${match(seeder, /FEED_KEY = '([^']+)'/, 'the seeder object key')}`;

const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';

function mockInsertReturning() {
  const values = vi.fn((v: Record<string, unknown>) => ({
    returning: vi.fn().mockResolvedValue([{ id: 'conn-1', provider: 'ics', feed_url: v.feed_url }]),
  }));
  mockDb.insert.mockReturnValue({ values });
  return values;
}

const ctx = (feedUrl: string) =>
  ({ provider: 'ics', feedUrl, accessToken: null, refreshToken: null, externalCalendarId: 'x' }) as never;

describe('GILLIGAN Rescue Watch Rota feed', () => {
  const realFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchSpy = vi.fn(async () => new Response(ICS, { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES;
  });

  it('the seeder feed URL is the MinIO gilligan-feeds object', () => {
    expect(SEED_FEED_URL).toBe('http://minio:9000/gilligan-feeds/rescue-watch-rota.ics');
  });

  it('is accepted at create and fetched at sync under the compose default', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = COMPOSE_DEFAULT;
    const values = mockInsertReturning();
    await createIcsConnection('u1', 'o1', { feed_url: SEED_FEED_URL });
    expect(values).toHaveBeenCalledTimes(1);
    await new IcsCalendarProvider().fetchEvents(ctx(SEED_FEED_URL), new Date(0), new Date());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('other paths on MinIO stay refused under the compose default', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = COMPOSE_DEFAULT;
    mockInsertReturning();
    await expect(
      createIcsConnection('u1', 'o1', { feed_url: 'http://minio:9000/bigbluebam-uploads/a.ics' }),
    ).rejects.toThrow(/not an allowed destination/);
  });

  it('is refused when an operator clears the prefix list', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = '';
    mockInsertReturning();
    await expect(createIcsConnection('u1', 'o1', { feed_url: SEED_FEED_URL })).rejects.toThrow(
      /not an allowed destination/,
    );
  });
});
