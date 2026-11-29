import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createInMemoryStorageDriver, type StorageDriver } from '@bigbluebam/storage';

// #491: the bin-av-scan and blank-file-process sweeps called storage with no timeout, and the
// minio client has none either. A black-holed endpoint hung the sweep before its first log line,
// the #485 outage handling (STORAGE_UNAVAILABLE, no charge) was never reached, and bin-av-scan's
// five slots filled with hung sweeps. These tests run the real worker storage helpers against a
// storage that never answers: every sweep must finish, charge nothing, and record the outage.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/av-config.js', () => ({
  resolveAvConfig: vi.fn(async () => ({ mode: 'eicar', clamavHost: null, clamavPort: 3310 })),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const { processBinAvScanJob } = await import('../src/jobs/bin-av-scan.job.js');
const { processBlankFileProcessJob } = await import('../src/jobs/blank-file-process.job.js');
const { STORAGE_DEFER_CAP, STORAGE_PROBE_KEY, SWEEP_STORAGE_BREAKER, SWEEP_TIME_BUDGET_MS, SweepBudget } = await import(
  '../src/utils/storage-deferral.js'
);

const TIMEOUT = 30;
const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

/** Everything that happened, in order: db statements, storage calls, and log lines. */
let events: string[];

function fakeDb(pending: () => unknown[], capped: () => unknown[] = () => []) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      executed.push({ text: flat, params });
      events.push(`db:${flat.slice(0, 30)}`);
      if (/^SELECT/i.test(flat) && /scan_status = 'error'|file_processing_status = 'failed'/.test(flat)) return capped();
      if (/^SELECT/i.test(flat)) return pending();
      if (/^UPDATE /i.test(flat)) return [{ id: 'row' }];
      return [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return executed;
}

/** A storage that accepts every call and never answers any of them, counting the calls. */
function blackHole() {
  const calls: string[] = [];
  const never = (op: string) => (key: string) => {
    calls.push(`${op}:${key}`);
    events.push(`storage:${op}`);
    return new Promise<never>(() => undefined);
  };
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    stat: never('stat'),
    getStream: never('get'),
    getRange: never('range'),
  };
  storage.__setWorkerStorageDriverForTests(driver);
  return calls;
}

const log = (level: string) =>
  vi.fn((...args: unknown[]) => {
    events.push(`log:${level}:${String(args.find((a) => typeof a === 'string'))}`);
  });
const logger = { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') } as unknown as Logger;
const job = <T>(data: T) => ({ id: 'j1', data }) as unknown as Job<T>;
const env = {} as never;
const updates = (ex: Executed[], table: string) => ex.filter((e) => e.text.startsWith(`UPDATE ${table}`));
const codes = (ex: Executed[]) =>
  ex
    .filter((e) => e.text.startsWith('INSERT INTO system_errors'))
    .map((e) => [...new Set(e.params.filter((p) => typeof p === 'string' && /^[A-Z_]+$/.test(p)))].join());

const assets = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `a${i}`, object_key: `k${i}`, current_version_id: 'v1', scan_attempts: 2 }));
const submissions = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `s${i}`,
    attachments: [{ filename: 'rsvp.pdf', content_type: 'application/pdf', storage_key: `org/blank/${i}.pdf` }],
    file_processing_attempts: 2,
  }));

beforeEach(() => {
  vi.clearAllMocks();
  events = [];
  storage.__setWorkerStorageTimeoutForTests(TIMEOUT);
});

afterEach(() => {
  storage.__setWorkerStorageTimeoutForTests(undefined);
  storage.__setWorkerStorageDriverForTests(undefined);
  vi.restoreAllMocks();
});

describe('bin-av-scan against a storage that never answers (#491)', () => {
  it('finishes, stops after the breaker, charges nothing, and records STORAGE_UNAVAILABLE', async () => {
    const calls = blackHole();
    const ex = fakeDb(() => assets(8));
    const t0 = Date.now();
    await processBinAvScanJob(job({}), env, logger);
    expect(Date.now() - t0).toBeLessThan(5_000);
    // SWEEP_STORAGE_BREAKER reads, then one probe, and no read of the other assets.
    expect(calls.filter((c) => c.startsWith('get:'))).toHaveLength(SWEEP_STORAGE_BREAKER);
    expect(calls.filter((c) => c === `stat:${STORAGE_PROBE_KEY}`)).toHaveLength(1);
    // Every asset waits uncharged, the ones it never tried included.
    const written = updates(ex, 'bin_assets');
    expect(written).toHaveLength(8);
    for (const u of written) expect(u.text).toMatch(/^UPDATE bin_assets SET scan_next_attempt_at = \$1::timestamptz WHERE/);
    expect(codes(ex)).toEqual(['STORAGE_UNAVAILABLE']);
    expect(events).toContain('log:info:bin-av-scan: sweep complete');
  });

  it('the recovery pass logs before its first storage call, stops at the breaker, and the scans do not wait again', async () => {
    const calls = blackHole();
    const capped = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      object_key: `capped${i}`,
      current_version_id: 'v1',
      scan_attempts: STORAGE_DEFER_CAP,
      scan_recoveries: 0,
    }));
    const ex = fakeDb(() => assets(4), () => capped);
    await processBinAvScanJob(job({}), env, logger);
    const firstStorage = events.findIndex((e) => e.startsWith('storage:'));
    const checking = events.findIndex((e) => e.startsWith('log:info:bin-av-scan: checking 6 asset(s)'));
    expect(checking).toBeGreaterThanOrEqual(0);
    expect(checking).toBeLessThan(firstStorage);
    expect(calls.filter((c) => c.startsWith('range:'))).toHaveLength(SWEEP_STORAGE_BREAKER);
    // The recovery pass already found storage down, so the scans do not read at all.
    expect(calls.filter((c) => c.startsWith('get:'))).toHaveLength(0);
    expect(calls.filter((c) => c === `stat:${STORAGE_PROBE_KEY}`)).toHaveLength(1);
    // Nothing goes back to pending and nothing is charged: only waits.
    for (const u of updates(ex, 'bin_assets')) expect(u.text).toMatch(/^UPDATE bin_assets SET scan_next_attempt_at = \$1::timestamptz WHERE/);
    expect(codes(ex)).toContain('STORAGE_UNAVAILABLE');
  });

  it('when storage answers the probe, reads that time out are the rows own: charged, and the sweep goes on', async () => {
    const memory = createInMemoryStorageDriver();
    const reads: string[] = [];
    storage.__setWorkerStorageDriverForTests({
      ...memory,
      // The probe gets "not found": storage answers. Every object GET hangs.
      getStream: (key: string) => {
        reads.push(key);
        return new Promise<never>(() => undefined);
      },
    });
    const ex = fakeDb(() => assets(5));
    await processBinAvScanJob(job({}), env, logger);
    expect(reads).toHaveLength(5);
    const charged = updates(ex, 'bin_assets').filter((u) => /SET scan_attempts = \$1/.test(u.text));
    expect(charged).toHaveLength(5);
    expect(codes(ex)).toEqual(['AV_STORAGE_DEFERRED']);
  });

  it('a sweep out of time takes no new row and leaves the rest untouched', async () => {
    const memory = createInMemoryStorageDriver();
    await memory.put('k0', Buffer.from('coconut census'));
    storage.__setWorkerStorageDriverForTests(memory);
    const ex = fakeDb(() => assets(3));
    // The sweep's own clock (#495): it starts at 0 and only this test moves it, so no amount of
    // load on the machine can spend the budget early or late.
    let now = 0;
    const clock = () => now;
    let reads = 0;
    const getStream = memory.getStream.bind(memory);
    storage.__setWorkerStorageDriverForTests({
      ...memory,
      getStream: async (key: string) => {
        reads += 1;
        // The first read takes the sweep past its budget.
        now = SWEEP_TIME_BUDGET_MS + 1;
        return getStream(key);
      },
    });
    await processBinAvScanJob(job({}), env, logger, { clock });
    expect(reads).toBe(1);
    expect(updates(ex, 'bin_assets')).toHaveLength(1);
    expect(events.some((e) => e.startsWith('log:warn:bin-av-scan: the sweep is out of time'))).toBe(true);
  });
});

describe('SweepBudget (#495): the one time budget both sweeps use, on an injectable clock', () => {
  it('starts on the clock it is given and is spent only past the budget', () => {
    let now = 1_000;
    const budget = new SweepBudget(() => now);
    expect(budget.started).toBe(1_000);
    expect(budget.spent()).toBe(false);
    now = 1_000 + SWEEP_TIME_BUDGET_MS;
    expect(budget.elapsed()).toBe(SWEEP_TIME_BUDGET_MS);
    expect(budget.spent()).toBe(false);
    now += 1;
    expect(budget.spent()).toBe(true);
  });
});

describe('blank-file-process against a storage that never answers (#491)', () => {
  it('finishes, stops after the breaker, charges nothing, and records STORAGE_UNAVAILABLE', async () => {
    const calls = blackHole();
    const ex = fakeDb(() => submissions(6));
    const t0 = Date.now();
    await processBlankFileProcessJob(job({}), logger);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls.filter((c) => c.startsWith('stat:org/'))).toHaveLength(SWEEP_STORAGE_BREAKER);
    expect(calls.filter((c) => c === `stat:${STORAGE_PROBE_KEY}`)).toHaveLength(1);
    const written = updates(ex, 'blank_submissions');
    expect(written).toHaveLength(6);
    for (const u of written) {
      expect(u.text).toMatch(/^UPDATE blank_submissions SET file_processing_next_attempt_at = \$1::timestamptz WHERE/);
    }
    expect(codes(ex)).toEqual(['STORAGE_UNAVAILABLE']);
  });

  it('the recovery pass logs before its first storage call and stops at the breaker', async () => {
    const calls = blackHole();
    const capped = submissions(5).map((s) => ({ ...s, file_processing_attempts: STORAGE_DEFER_CAP }));
    const ex = fakeDb(() => [], () => capped);
    await processBlankFileProcessJob(job({}), logger);
    const firstStorage = events.findIndex((e) => e.startsWith('storage:'));
    const checking = events.findIndex((e) => e.startsWith('log:info:blank-file-process: checking 5 submission(s)'));
    expect(checking).toBeGreaterThanOrEqual(0);
    expect(checking).toBeLessThan(firstStorage);
    expect(calls.filter((c) => c.startsWith('stat:org/'))).toHaveLength(SWEEP_STORAGE_BREAKER);
    for (const u of updates(ex, 'blank_submissions')) {
      expect(u.text).toMatch(/^UPDATE blank_submissions SET file_processing_next_attempt_at = \$1::timestamptz WHERE/);
    }
    expect(codes(ex)).toEqual(['STORAGE_UNAVAILABLE']);
  });
});
