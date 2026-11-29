import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { StorageNotConfiguredError } from '@bigbluebam/storage';

// #482: bin-av-scan and blank-file-process left a row pending forever on any storage error, with
// no system_errors row, and an oldest-first pick let rows that never read starve newer uploads.
// Deferral is now counted on the row with a backoff, the pick is fewest-deferrals-first among rows
// whose time has come, the cap gives a terminal verdict with a system_errors row, and a worker
// with no storage settings records STORAGE_NOT_CONFIGURED instead of deferring silently.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/storage.js', () => ({
  getObjectBuffer: vi.fn(),
  statObject: vi.fn(),
  presignedGetUrl: vi.fn(async () => null),
}));
vi.mock('../src/utils/av-config.js', () => ({
  resolveAvConfig: vi.fn(async () => ({ mode: 'eicar', clamavHost: null, clamavPort: 3310 })),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const { processBinAvScanJob } = await import('../src/jobs/bin-av-scan.job.js');
const { processBlankFileProcessJob } = await import('../src/jobs/blank-file-process.job.js');
const { STORAGE_DEFER_CAP, storageDeferral } = await import('../src/utils/storage-deferral.js');

const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

/** A db whose execute renders each drizzle query and answers SELECTs from `select`. */
function fakeDb(select: (text: string) => unknown[]) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      executed.push({ text: flat, params });
      return /^SELECT/i.test(flat) ? select(flat) : [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return executed;
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = <T>(data: T) => ({ id: 'j1', data }) as unknown as Job<T>;
const env = {} as never;
const outage = () => Object.assign(new Error('Please reduce your request rate'), { code: 'SlowDown' });
const updates = (ex: Executed[], table: string) => ex.filter((e) => e.text.startsWith(`UPDATE ${table}`));
const systemErrors = (ex: Executed[]) => ex.filter((e) => e.text.startsWith('INSERT INTO system_errors'));
function first<T>(items: T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('expected at least one');
  return item;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('storageDeferral backoff and cap (#482)', () => {
  it('backs off 1, 2, 4 ... minutes up to an hour, then gives up at the cap', () => {
    const now = new Date('2026-11-29T00:00:00Z');
    const waits: number[] = [];
    let attempts = 0;
    for (;;) {
      const next = storageDeferral(attempts, now);
      if (next.kind === 'exhausted') {
        expect(next.attempts).toBe(STORAGE_DEFER_CAP);
        break;
      }
      waits.push((next.nextAttemptAt.getTime() - now.getTime()) / 60_000);
      attempts = next.attempts;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60]);
  });
});

describe('bin-av-scan sweep (#482)', () => {
  it('picks rows whose backoff has passed, fewest deferrals first', async () => {
    const ex = fakeDb(() => []);
    await processBinAvScanJob(job({}), env, logger);
    const pick = first(ex).text;
    expect(pick).toMatch(/scan_next_attempt_at IS NULL OR scan_next_attempt_at <= now\(\)/);
    expect(pick).toMatch(/ORDER BY scan_attempts ASC, created_at ASC/);
  });

  it('a storage error defers with a counted attempt and a later try, and the sweep records it', async () => {
    const ex = fakeDb(() => [{ id: 'a1', object_key: 'k1', scan_attempts: 2 }]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(outage());
    await processBinAvScanJob(job({}), env, logger);
    const defer = first(updates(ex, 'bin_assets'));
    expect(defer.text).toMatch(/SET scan_attempts = \$1, scan_next_attempt_at = \$2::timestamptz/);
    expect(defer.params[0]).toBe(3);
    // An ISO string, never a JS Date in a raw template (#358).
    expect(new Date(String(defer.params[1])).getTime()).toBeGreaterThan(Date.now());
    expect(defer.text).not.toMatch(/scan_status =\s*\$/);
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(first(recorded).params).toContain('AV_STORAGE_DEFERRED');
    // Sweep-level rows are throttled.
    expect(first(recorded).text).toMatch(/WHERE NOT EXISTS/);
  });

  it('at the cap the asset is marked error and a system_errors row names why', async () => {
    const ex = fakeDb(() => [{ id: 'a1', object_key: 'k1', scan_attempts: STORAGE_DEFER_CAP - 1 }]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(outage());
    await processBinAvScanJob(job({}), env, logger);
    const verdict = first(updates(ex, 'bin_assets'));
    expect(verdict.text).toMatch(/SET scan_status = \$1/);
    expect(verdict.params[0]).toBe('error');
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(first(recorded).params).toContain('AV_STORAGE_RETRIES_EXHAUSTED');
  });

  it('no storage settings records STORAGE_NOT_CONFIGURED and counts no attempt', async () => {
    const ex = fakeDb(() => [
      { id: 'a1', object_key: 'k1', scan_attempts: 0 },
      { id: 'a2', object_key: 'k2', scan_attempts: 0 },
    ]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(new StorageNotConfiguredError());
    await processBinAvScanJob(job({}), env, logger);
    expect(updates(ex, 'bin_assets')).toHaveLength(0);
    expect(storage.getObjectBuffer).toHaveBeenCalledTimes(1);
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(first(recorded).params).toContain('STORAGE_NOT_CONFIGURED');
  });

  it('a readable object still gets its verdict, and nothing is recorded', async () => {
    const ex = fakeDb(() => [{ id: 'a1', object_key: 'k1', scan_attempts: 4 }]);
    vi.mocked(storage.getObjectBuffer).mockResolvedValue(Buffer.from('coconut census'));
    await processBinAvScanJob(job({}), env, logger);
    const verdict = first(updates(ex, 'bin_assets'));
    expect(verdict.params[0]).toBe('clean');
    expect(systemErrors(ex)).toHaveLength(0);
  });
});

describe('blank-file-process sweep (#482)', () => {
  const submission = (attempts: number) => ({
    id: 's1',
    attachments: [{ filename: 'rsvp.pdf', content_type: 'application/pdf', storage_key: 'org/blank/rsvp.pdf' }],
    file_processing_attempts: attempts,
  });

  it('picks rows whose backoff has passed, fewest deferrals first', async () => {
    const ex = fakeDb(() => []);
    await processBlankFileProcessJob(job({}), logger);
    const pick = first(ex).text;
    expect(pick).toMatch(/file_processing_next_attempt_at IS NULL OR file_processing_next_attempt_at <= now\(\)/);
    expect(pick).toMatch(/ORDER BY file_processing_attempts ASC, submitted_at ASC/);
  });

  it('a storage error defers with a counted attempt and the sweep records it', async () => {
    const ex = fakeDb(() => [submission(0)]);
    vi.mocked(storage.statObject).mockRejectedValue(outage());
    await processBlankFileProcessJob(job({}), logger);
    const defer = first(updates(ex, 'blank_submissions'));
    expect(defer.text).toMatch(/SET file_processing_attempts = \$1, file_processing_next_attempt_at = \$2::timestamptz/);
    expect(defer.params[0]).toBe(1);
    expect(systemErrors(ex).map((e) => e.params)).toEqual([expect.arrayContaining(['BLANK_STORAGE_DEFERRED'])]);
  });

  it('at the cap the submission is failed with a reason and a system_errors row', async () => {
    const ex = fakeDb(() => [submission(STORAGE_DEFER_CAP - 1)]);
    vi.mocked(storage.statObject).mockRejectedValue(outage());
    await processBlankFileProcessJob(job({}), logger);
    const verdict = first(updates(ex, 'blank_submissions'));
    expect(verdict.text).toMatch(/file_processing_status = 'failed'/);
    expect(String(verdict.params[0])).toMatch(/after 12 attempts/);
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(first(recorded).params).toContain('BLANK_STORAGE_RETRIES_EXHAUSTED');
    // A per-row verdict is always written, never throttled away.
    expect(first(recorded).text).not.toMatch(/NOT EXISTS/);
  });

  it('no storage settings records STORAGE_NOT_CONFIGURED and counts no attempt', async () => {
    const ex = fakeDb(() => [submission(0)]);
    vi.mocked(storage.statObject).mockRejectedValue(new StorageNotConfiguredError());
    await processBlankFileProcessJob(job({}), logger);
    expect(updates(ex, 'blank_submissions')).toHaveLength(0);
    expect(systemErrors(ex).map((e) => e.params)).toEqual([expect.arrayContaining(['STORAGE_NOT_CONFIGURED'])]);
  });

  it('a missing object is still a rejection, not a deferral', async () => {
    const ex = fakeDb(() => [submission(0)]);
    vi.mocked(storage.statObject).mockResolvedValue(null);
    await processBlankFileProcessJob(job({}), logger);
    const verdict = first(updates(ex, 'blank_submissions'));
    expect(verdict.text).toMatch(/file_processing_status = 'failed'/);
    expect(String(verdict.params[0])).toMatch(/not found in storage/);
    expect(systemErrors(ex)).toHaveLength(0);
  });
});
