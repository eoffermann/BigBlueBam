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

/**
 * A db whose execute renders each drizzle query and answers SELECTs from `select`. An UPDATE
 * answers from `update`, which by default reports the row as written; returning [] stands for a
 * row that changed under the sweep (#484).
 */
function fakeDb(select: (text: string) => unknown[], update: (e: Executed) => unknown[] = () => [{ id: 'row' }]) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      const e = { text: flat, params };
      executed.push(e);
      if (/^SELECT/i.test(flat)) return select(flat);
      if (/^UPDATE /i.test(flat)) return update(e);
      return [];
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

describe('bin-av-scan writes only to the bytes it read (#484)', () => {
  // The live row, as bin-api leaves it. Uploading a new version sets a new object key and
  // version and puts the row back to pending, exactly like the row the sweep picked.
  interface LiveRow {
    object_key: string;
    current_version_id: string;
    scan_status: string;
    scan_attempts: number;
  }
  const v1 = (): LiveRow => ({ object_key: 'k1', current_version_id: 'v1', scan_status: 'pending', scan_attempts: 0 });
  const uploadV2 = (row: LiveRow) => Object.assign(row, { object_key: 'k2', current_version_id: 'v2', scan_status: 'pending', scan_attempts: 0 });
  /**
   * Apply a worker UPDATE to the live row the way postgres would: a status-only guard matches
   * any pending row (the pre-#484 bug); an object-key / version guard matches only the bytes
   * whose key and version it carries.
   */
  const guardMatches = (row: LiveRow, e: Executed) =>
    /scan_status = 'pending'/.test(e.text) &&
    row.scan_status === 'pending' &&
    (!/object_key = \$/.test(e.text) || e.params.includes(row.object_key)) &&
    (!/current_version_id IS NOT DISTINCT FROM/.test(e.text) || e.params.includes(row.current_version_id));
  function liveDb(row: LiveRow) {
    return fakeDb(
      () => [{ id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: row.scan_attempts }],
      (e) => {
        if (!guardMatches(row, e)) return [];
        if (/^UPDATE bin_assets SET scan_status = \$1/.test(e.text)) row.scan_status = String(e.params[0]);
        else if (/SET scan_attempts = \$1/.test(e.text)) row.scan_attempts = Number(e.params[0]);
        return [{ id: 'a1' }];
      },
    );
  }

  it('every write is guarded on the object key and version that were read', async () => {
    const ex = fakeDb(() => [{ id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: 0 }]);
    vi.mocked(storage.getObjectBuffer).mockResolvedValueOnce(Buffer.from('coconut census'));
    await processBinAvScanJob(job({}), env, logger);
    const verdict = first(updates(ex, 'bin_assets'));
    expect(verdict.text).toMatch(/scan_status = 'pending' AND object_key = \$\d+ AND current_version_id IS NOT DISTINCT FROM \$\d+/);
    expect(verdict.text).toMatch(/RETURNING id/);
    expect(verdict.params).toEqual(expect.arrayContaining(['clean', 'a1', 'k1', 'v1']));

    const ex2 = fakeDb(() => [{ id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: 0 }]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValueOnce(outage());
    await processBinAvScanJob(job({}), env, logger);
    const defer = first(updates(ex2, 'bin_assets'));
    expect(defer.text).toMatch(/SET scan_attempts = .* object_key = \$\d+ AND current_version_id IS NOT DISTINCT FROM \$\d+/);
    expect(defer.params).toEqual(expect.arrayContaining(['k1', 'v1']));
  });

  it('a new version uploaded during the scan is not marked clean by the old file', async () => {
    const row = v1();
    const ex = liveDb(row);
    vi.mocked(storage.getObjectBuffer).mockImplementationOnce(async () => {
      uploadV2(row); // the user uploads version 2 while version 1 is being scanned
      return Buffer.from('version one bytes');
    });
    await processBinAvScanJob(job({}), env, logger);
    expect(row).toMatchObject({ object_key: 'k2', scan_status: 'pending' });
    expect(systemErrors(ex)).toHaveLength(0);
  });

  it("an old file's storage deferral does not land on the new version", async () => {
    const row = v1();
    liveDb(row);
    vi.mocked(storage.getObjectBuffer).mockImplementationOnce(async () => {
      uploadV2(row);
      throw outage();
    });
    await processBinAvScanJob(job({}), env, logger);
    // The new bytes keep their fresh attempts.
    expect(row).toMatchObject({ object_key: 'k2', scan_status: 'pending', scan_attempts: 0 });
  });

  it('an old file that hits the storage cap does not mark the new version error', async () => {
    const row = { ...v1(), scan_attempts: STORAGE_DEFER_CAP - 1 };
    const ex = liveDb(row);
    vi.mocked(storage.getObjectBuffer).mockImplementationOnce(async () => {
      uploadV2(row);
      throw outage();
    });
    await processBinAvScanJob(job({}), env, logger);
    expect(row).toMatchObject({ object_key: 'k2', scan_status: 'pending', scan_attempts: 0 });
    // No AV_STORAGE_RETRIES_EXHAUSTED row for a file that is no longer the asset's bytes.
    expect(systemErrors(ex).flatMap((e) => e.params)).not.toContain('AV_STORAGE_RETRIES_EXHAUSTED');
  });

  it('when the bytes did not change the verdict lands as before', async () => {
    const row = v1();
    liveDb(row);
    vi.mocked(storage.getObjectBuffer).mockResolvedValueOnce(Buffer.from('coconut census'));
    await processBinAvScanJob(job({}), env, logger);
    expect(row.scan_status).toBe('clean');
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
