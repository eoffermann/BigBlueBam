import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { StorageNotConfiguredError } from '@bigbluebam/storage';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// #482: bin-av-scan and blank-file-process left a row pending forever on any storage error, with
// no system_errors row, and an oldest-first pick let rows that never read starve newer uploads.
// Deferral is now counted on the row with a backoff, the pick is fewest-deferrals-first among rows
// whose time has come, the cap gives a terminal verdict with a system_errors row, and a worker
// with no storage settings records STORAGE_NOT_CONFIGURED instead of deferring silently.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/storage.js', () => {
  const getObjectBuffer = vi.fn();
  return {
    getObjectBuffer,
    // bin-av-scan streams the object (#505); here the stream is the one buffer the read mock
    // gives, so each test drives both sweeps through getObjectBuffer.
    streamObject: vi.fn(async (key: string, onChunk: (chunk: Buffer) => unknown) => {
      const body = (await getObjectBuffer(key)) as Buffer | null;
      if (!body) return null;
      await onChunk(body);
      return { outcome: 'read', bytes: body.length, stopped: false };
    }),
    statObject: vi.fn(),
    readFirstByte: vi.fn(),
    presignedGetUrl: vi.fn(async () => null),
  };
});
vi.mock('../src/utils/av-config.js', () => ({
  resolveAvConfig: vi.fn(async () => ({ mode: 'eicar', clamavHost: null, clamavPort: 3310 })),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const { processBinAvScanJob } = await import('../src/jobs/bin-av-scan.job.js');
const { processBlankFileProcessJob } = await import('../src/jobs/blank-file-process.job.js');
const { STORAGE_DEFER_CAP, STORAGE_PROBE_KEY, STORAGE_RECOVERY_CAP, storageDeferral } = await import(
  '../src/utils/storage-deferral.js'
);

const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

/**
 * A db whose execute renders each drizzle query and answers SELECTs from `select`. An UPDATE
 * answers from `update`, which by default reports the row as written; returning [] stands for a
 * row that changed under the sweep (#484). The recovery pass's SELECT of rows the storage cap
 * failed answers from `capped` (#485), none by default.
 */
function fakeDb(
  select: (text: string) => unknown[],
  update: (e: Executed) => unknown[] = () => [{ id: 'row' }],
  capped: () => unknown[] = () => [],
) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      const e = { text: flat, params };
      executed.push(e);
      if (/^SELECT/i.test(flat) && /scan_status = 'error'|file_processing_status = 'failed'/.test(flat)) return capped();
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

/** The sweep's pick of pending rows (the recovery pass's SELECT runs before it, #485). */
const pick = (ex: Executed[]) => first(ex.filter((e) => /^SELECT/.test(e.text) && /status = 'pending'/.test(e.text))).text;
/** Storage that fails reads of the given keys and answers everything else (the probe included). */
const failingOnly =
  (...keys: string[]) =>
  async (key: string) => {
    if (keys.includes(key)) throw outage();
    return null;
  };

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations; storage behaviour is set per test.
  vi.mocked(storage.getObjectBuffer).mockReset();
  vi.mocked(storage.statObject).mockReset();
  vi.mocked(storage.readFirstByte).mockReset();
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
    const text = pick(ex);
    expect(text).toMatch(/scan_next_attempt_at IS NULL OR scan_next_attempt_at <= now\(\)/);
    expect(text).toMatch(/ORDER BY scan_attempts ASC, created_at ASC/);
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
    const text = pick(ex);
    expect(text).toMatch(/file_processing_next_attempt_at IS NULL OR file_processing_next_attempt_at <= now\(\)/);
    expect(text).toMatch(/ORDER BY file_processing_attempts ASC, submitted_at ASC/);
  });

  it('a storage error defers with a counted attempt and the sweep records it', async () => {
    const ex = fakeDb(() => [submission(0)]);
    // This object fails while storage answers the probe: a row-specific failure (#485).
    vi.mocked(storage.statObject).mockImplementation(failingOnly('org/blank/rsvp.pdf') as never);
    await processBlankFileProcessJob(job({}), logger);
    const defer = first(updates(ex, 'blank_submissions'));
    expect(defer.text).toMatch(/SET file_processing_attempts = \$1, file_processing_next_attempt_at = \$2::timestamptz/);
    expect(defer.params[0]).toBe(1);
    expect(systemErrors(ex).map((e) => e.params)).toEqual([expect.arrayContaining(['BLANK_STORAGE_DEFERRED'])]);
  });

  it('at the cap the submission is failed with a reason and a system_errors row', async () => {
    const ex = fakeDb(() => [submission(STORAGE_DEFER_CAP - 1)]);
    vi.mocked(storage.statObject).mockImplementation(failingOnly('org/blank/rsvp.pdf') as never);
    await processBlankFileProcessJob(job({}), logger);
    const verdict = first(updates(ex, 'blank_submissions'));
    expect(verdict.text).toMatch(/file_processing_status = 'failed'/);
    expect(String(verdict.params[0])).toMatch(/after 12 attempts/);
    // The submission's owners see a plain reason, never the storage error text.
    expect(String(verdict.params[0])).not.toMatch(/reduce your request rate/);
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(first(recorded).params).toContain('BLANK_STORAGE_RETRIES_EXHAUSTED');
    // A cap the recovery pass will look at again is throttled for this submission only (#490).
    expect(first(recorded).text).toMatch(/NOT EXISTS .* payload->>\$\d+ = \$\d+/);
    expect(first(recorded).params).toEqual(expect.arrayContaining(['submission_id', 's1']));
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

describe('a storage-wide outage charges no attempts, and capped rows come back (#485)', () => {
  /** The error code of each system_errors row (a throttled insert carries it twice). */
  const codes = (ex: Executed[]) =>
    systemErrors(ex).map((e) => [...new Set(e.params.filter((p) => typeof p === 'string' && /^[A-Z_]+$/.test(p)))].join());
  const probed = () => vi.mocked(storage.statObject).mock.calls.some(([k]) => k === STORAGE_PROBE_KEY);

  it('bin: when no asset reads and the probe fails, nothing is charged and nothing is capped', async () => {
    const ex = fakeDb(() => [
      { id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: 3 },
      { id: 'a2', object_key: 'k2', current_version_id: 'v2', scan_attempts: STORAGE_DEFER_CAP - 1 },
    ]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(outage());
    vi.mocked(storage.statObject).mockRejectedValue(outage());
    await processBinAvScanJob(job({}), env, logger);
    const written = updates(ex, 'bin_assets');
    expect(written).toHaveLength(2);
    for (const u of written) {
      expect(u.text).toMatch(/^UPDATE bin_assets SET scan_next_attempt_at = \$1::timestamptz WHERE/);
      expect(u.text).not.toMatch(/scan_attempts =|SET scan_status/);
    }
    expect(probed()).toBe(true);
    expect(codes(ex)).toEqual(['STORAGE_UNAVAILABLE']);
    expect(first(systemErrors(ex)).text).toMatch(/WHERE NOT EXISTS/);
  });

  it('bin: when another asset read this sweep, the failure is charged without a probe', async () => {
    const ex = fakeDb(() => [
      { id: 'a1', object_key: 'ok', current_version_id: 'v1', scan_attempts: 0 },
      { id: 'a2', object_key: 'bad', current_version_id: 'v2', scan_attempts: 0 },
    ]);
    vi.mocked(storage.getObjectBuffer).mockImplementation(async (key: string) => {
      if (key === 'bad') throw outage();
      return Buffer.from('coconut census');
    });
    await processBinAvScanJob(job({}), env, logger);
    const charged = updates(ex, 'bin_assets').find((u) => /SET scan_attempts = \$1/.test(u.text));
    expect(charged?.params[0]).toBe(1);
    expect(probed()).toBe(false);
    expect(codes(ex)).toEqual(['AV_STORAGE_DEFERRED']);
  });

  it('bin: the cap verdict records the cap and when to check the object again', async () => {
    const ex = fakeDb(() => [{ id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: STORAGE_DEFER_CAP - 1 }]);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(outage());
    vi.mocked(storage.statObject).mockResolvedValue(null); // storage answers; only k1 fails
    await processBinAvScanJob(job({}), env, logger);
    const verdict = first(updates(ex, 'bin_assets'));
    expect(verdict.text).toMatch(/SET scan_status = \$1, scan_attempts = \$2, scan_next_attempt_at = \$3::timestamptz/);
    expect(verdict.params.slice(0, 2)).toEqual(['error', STORAGE_DEFER_CAP]);
    expect(new Date(String(verdict.params[2])).getTime()).toBeGreaterThan(Date.now());
  });

  it('bin: a capped asset whose object answers again goes back to pending; one that does not waits', async () => {
    const ex = fakeDb(
      () => [],
      () => [{ id: 'row' }],
      () => [
        { id: 'c1', object_key: 'back', current_version_id: 'v1', scan_attempts: STORAGE_DEFER_CAP },
        { id: 'c2', object_key: 'still-bad', current_version_id: 'v2', scan_attempts: STORAGE_DEFER_CAP - 1 },
      ],
    );
    vi.mocked(storage.readFirstByte).mockImplementation((async (key: string) => {
      if (key === 'still-bad') throw outage();
      return true;
    }) as never);
    await processBinAvScanJob(job({}), env, logger);
    const capSelect = first(ex.filter((e) => /^SELECT/.test(e.text) && /scan_status = 'error'/.test(e.text)));
    // A literal, so the planner can use the 0380 partial index.
    expect(capSelect.text).toMatch(/scan_status = 'error' AND scan_attempts >= 11 /);
    const [back, wait] = updates(ex, 'bin_assets');
    expect(back?.text).toMatch(/SET scan_status = 'pending', scan_attempts = 0, scan_next_attempt_at = NULL/);
    expect(back?.text).toMatch(/object_key = \$\d+ AND current_version_id IS NOT DISTINCT FROM/);
    expect(back?.params).toEqual(expect.arrayContaining(['c1', 'back', 'v1']));
    expect(wait?.text).toMatch(/SET scan_next_attempt_at = \$1::timestamptz/);
    expect(wait?.params).toEqual(expect.arrayContaining(['c2', 'still-bad']));
  });

  it('bin: a targeted scan does not run the recovery pass', async () => {
    const ex = fakeDb(() => []);
    await processBinAvScanJob(job({ asset_id: 'a1' }), env, logger);
    expect(ex.some((e) => /scan_status = 'error'/.test(e.text))).toBe(false);
  });

  const submission = (attempts: number, key = 'org/blank/rsvp.pdf') => ({
    id: 's1',
    attachments: [{ filename: 'rsvp.pdf', content_type: 'application/pdf', storage_key: key }],
    file_processing_attempts: attempts,
  });

  it('blank: when storage answers nothing, no attempt is charged and the submission is not failed', async () => {
    const ex = fakeDb(() => [submission(STORAGE_DEFER_CAP - 1)]);
    vi.mocked(storage.statObject).mockRejectedValue(outage());
    await processBlankFileProcessJob(job({}), logger);
    const [u] = updates(ex, 'blank_submissions');
    expect(updates(ex, 'blank_submissions')).toHaveLength(1);
    expect(u?.text).toMatch(/^UPDATE blank_submissions SET file_processing_next_attempt_at = \$1::timestamptz WHERE/);
    expect(u?.text).not.toMatch(/'failed'|file_processing_attempts =/);
    expect(codes(ex)).toEqual(['STORAGE_UNAVAILABLE']);
  });

  it('blank: the cap failure is checked again later, and a capped submission whose objects answer goes back to pending', async () => {
    const capped = fakeDb(() => [submission(STORAGE_DEFER_CAP - 1)]);
    vi.mocked(storage.statObject).mockImplementation(failingOnly('org/blank/rsvp.pdf') as never);
    await processBlankFileProcessJob(job({}), logger);
    const verdict = first(updates(capped, 'blank_submissions'));
    expect(verdict.text).toMatch(/file_processing_next_attempt_at = \$\d+::timestamptz/);

    vi.mocked(storage.statObject).mockReset();
    vi.mocked(storage.statObject).mockResolvedValue({ size: 3, contentType: 'application/pdf' });
    const ex = fakeDb(
      () => [],
      () => [{ id: 's1' }],
      () => [{ ...submission(STORAGE_DEFER_CAP), file_processing_attempts: STORAGE_DEFER_CAP }],
    );
    await processBlankFileProcessJob(job({}), logger);
    const back = first(updates(ex, 'blank_submissions'));
    expect(back.text).toMatch(/SET file_processing_status = 'pending', file_processing_error = NULL, file_processing_attempts = 0/);
    expect(back.text).toMatch(/file_processing_status = 'failed' AND file_processing_attempts >= 12/);
    expect(storage.statObject).toHaveBeenCalledWith('org/blank/rsvp.pdf');
  });

  it('migration 0380 indexes the same cap the worker uses', () => {
    const migration = readFileSync(
      fileURLToPath(new URL('../../../infra/postgres/migrations/0380_storage_cap_recovery_index.sql', import.meta.url)),
      'utf8',
    );
    expect(migration).toContain(`WHERE scan_status = 'error' AND scan_attempts >= ${STORAGE_DEFER_CAP - 1};`);
    expect(migration).toContain(`WHERE file_processing_status = 'failed' AND file_processing_attempts >= ${STORAGE_DEFER_CAP};`);
  });
});

describe('the cap recovery reads like the scan and is bounded (#490)', () => {
  const codes = (ex: Executed[]) =>
    systemErrors(ex).map((e) => [...new Set(e.params.filter((p) => typeof p === 'string' && /^[A-Z_]+$/.test(p)))].join());
  const cappedAsset = (recoveries = 0) => ({
    id: 'c1',
    object_key: 'archived',
    current_version_id: 'v1',
    scan_attempts: STORAGE_DEFER_CAP,
    scan_recoveries: recoveries,
  });

  it('bin: an object whose HEAD answers but whose GET fails stays capped', async () => {
    const ex = fakeDb(() => [], () => [{ id: 'row' }], () => [cappedAsset()]);
    // HEAD answers (the pre-#490 check passed here); the ranged GET fails like the scan's read.
    vi.mocked(storage.statObject).mockResolvedValue({ size: 10, contentType: 'application/pdf' });
    vi.mocked(storage.readFirstByte).mockRejectedValue(Object.assign(new Error('InvalidObjectState'), { code: 'InvalidObjectState' }));
    await processBinAvScanJob(job({}), env, logger);
    expect(storage.readFirstByte).toHaveBeenCalledWith('archived');
    const written = updates(ex, 'bin_assets');
    expect(written).toHaveLength(1);
    expect(first(written).text).toMatch(/^UPDATE bin_assets SET scan_next_attempt_at = \$1::timestamptz WHERE/);
    expect(first(written).text).not.toMatch(/'pending'/);
  });

  it('bin: only assets with recoveries left are checked, and going back counts a recovery', async () => {
    const ex = fakeDb(() => [], () => [{ id: 'row' }], () => [cappedAsset(1)]);
    vi.mocked(storage.readFirstByte).mockResolvedValue(true);
    await processBinAvScanJob(job({}), env, logger);
    const capSelect = first(ex.filter((e) => /^SELECT/.test(e.text) && /scan_status = 'error'/.test(e.text)));
    expect(capSelect.text).toMatch(/AND scan_recoveries < \$\d+/);
    expect(capSelect.params).toContain(STORAGE_RECOVERY_CAP);
    const back = first(updates(ex, 'bin_assets'));
    expect(back.text).toMatch(/scan_recoveries = scan_recoveries \+ 1/);
    expect(back.text).toMatch(/AND scan_recoveries < \$\d+/);
  });

  it('bin: a cap the recovery will revisit is throttled per asset; the last cap is always written', async () => {
    const pendingAt = (recoveries: number) => [
      { id: 'a1', object_key: 'k1', current_version_id: 'v1', scan_attempts: STORAGE_DEFER_CAP - 1, scan_recoveries: recoveries },
    ];
    const answersOnlyProbe = (async (key: string) => {
      if (key === STORAGE_PROBE_KEY) return null;
      throw outage();
    }) as never;

    const ex = fakeDb(() => pendingAt(0));
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(outage());
    vi.mocked(storage.statObject).mockImplementation(answersOnlyProbe);
    await processBinAvScanJob(job({}), env, logger);
    const revisit = first(systemErrors(ex));
    expect(codes(ex)).toEqual(['AV_STORAGE_RETRIES_EXHAUSTED']);
    expect(revisit.text).toMatch(/NOT EXISTS .* payload->>\$\d+ = \$\d+/);
    expect(revisit.params).toEqual(expect.arrayContaining(['asset_id', 'a1']));
    expect(revisit.params.join(' ')).toMatch(/checked again hourly/);

    const last = fakeDb(() => pendingAt(STORAGE_RECOVERY_CAP));
    await processBinAvScanJob(job({}), env, logger);
    const final = first(systemErrors(last));
    expect(final.text).not.toMatch(/NOT EXISTS/);
    expect(final.params.join(' ')).toMatch(/no longer checked automatically/);
  });

  it('blank: only submissions with recoveries left are checked, and the last cap says so', async () => {
    const ex = fakeDb(() => [], () => [{ id: 's1' }], () => [
      {
        id: 's1',
        attachments: [{ filename: 'rsvp.pdf', storage_key: 'org/blank/rsvp.pdf' }],
        file_processing_attempts: STORAGE_DEFER_CAP,
        file_processing_recoveries: 2,
      },
    ]);
    vi.mocked(storage.statObject).mockResolvedValue({ size: 3, contentType: 'application/pdf' });
    await processBlankFileProcessJob(job({}), logger);
    const capSelect = first(ex.filter((e) => /^SELECT/.test(e.text) && /file_processing_status = 'failed'/.test(e.text)));
    expect(capSelect.text).toMatch(/AND file_processing_recoveries < \$\d+/);
    const back = first(updates(ex, 'blank_submissions'));
    expect(back.text).toMatch(/file_processing_recoveries = file_processing_recoveries \+ 1/);

    const last = fakeDb(() => [
      {
        id: 's1',
        attachments: [{ filename: 'rsvp.pdf', content_type: 'application/pdf', storage_key: 'org/blank/rsvp.pdf' }],
        file_processing_attempts: STORAGE_DEFER_CAP - 1,
        file_processing_recoveries: STORAGE_RECOVERY_CAP,
      },
    ]);
    vi.mocked(storage.statObject).mockReset();
    vi.mocked(storage.statObject).mockImplementation(failingOnly('org/blank/rsvp.pdf') as never);
    await processBlankFileProcessJob(job({}), logger);
    const verdict = first(updates(last, 'blank_submissions'));
    expect(String(verdict.params[0])).toMatch(/will not be checked again automatically/);
    const final = first(systemErrors(last));
    expect(final.text).not.toMatch(/NOT EXISTS/);
  });

  it('migration 0381 adds the recovery counters the worker reads', () => {
    const migration = readFileSync(
      fileURLToPath(new URL('../../../infra/postgres/migrations/0381_storage_cap_recovery_count.sql', import.meta.url)),
      'utf8',
    );
    expect(migration).toContain('ALTER TABLE bin_assets ADD COLUMN IF NOT EXISTS scan_recoveries integer NOT NULL DEFAULT 0;');
    expect(migration).toContain(
      'ALTER TABLE blank_submissions ADD COLUMN IF NOT EXISTS file_processing_recoveries integer NOT NULL DEFAULT 0;',
    );
  });
});
