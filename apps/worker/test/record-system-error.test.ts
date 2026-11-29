import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// #483: recordSystemError is the worker's one system_errors writer. Every text column is clipped
// to its width (the old sweep recorder clipped only the message, so a long code or route failed
// the insert and the catch hid it), and an optional throttle skips a repeat of the same route and
// code inside the window.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));

const { getDb } = await import('../src/utils/db.js');
const { recordSystemError, recordWorkerError, SYSTEM_ERROR_LIMITS } = await import('../src/utils/record-error.js');

const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

function fakeDb(fail = false) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      executed.push({ text: text.replace(/\s+/g, ' ').trim(), params });
      if (fail) throw new Error('value too long for type character varying(80)');
      return [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return { db, executed };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('recordSystemError (#483)', () => {
  it('clips route, code, message and stack to the column widths', async () => {
    const { db, executed } = fakeDb();
    await recordSystemError(db as never, {
      route: 'r'.repeat(400),
      errorCode: 'C'.repeat(200),
      message: 'm'.repeat(10_000),
      stack: 's'.repeat(40_000),
      payload: { asset_id: 'a1' },
    });
    expect(executed).toHaveLength(1);
    const [row] = executed;
    expect(row?.text).toMatch(/^INSERT INTO system_errors/);
    const strings = row?.params.filter((p): p is string => typeof p === 'string') ?? [];
    expect(strings).toContain('r'.repeat(SYSTEM_ERROR_LIMITS.route));
    expect(strings).toContain('C'.repeat(SYSTEM_ERROR_LIMITS.errorCode));
    expect(strings).toContain('m'.repeat(SYSTEM_ERROR_LIMITS.message));
    expect(strings).toContain('s'.repeat(SYSTEM_ERROR_LIMITS.stack));
    expect(strings).toContain(JSON.stringify({ asset_id: 'a1' }));
    expect(strings.every((s) => s.length <= SYSTEM_ERROR_LIMITS.stack)).toBe(true);
  });

  it('without throttleMs every call is written', async () => {
    const { db, executed } = fakeDb();
    await recordSystemError(db as never, { route: 'bin-av-scan', errorCode: 'AV_SCAN_ERROR', message: 'x' });
    expect(executed[0]?.text).not.toMatch(/NOT EXISTS/);
  });

  it('with throttleMs the insert skips a recent row for the same route and code', async () => {
    const { db, executed } = fakeDb();
    const before = Date.now();
    await recordSystemError(db as never, {
      route: 'bin-av-scan',
      errorCode: 'AV_STORAGE_DEFERRED',
      message: 'x',
      throttleMs: 60 * 60_000,
    });
    const [row] = executed;
    expect(row?.text).toMatch(/WHERE NOT EXISTS \( SELECT 1 FROM system_errors WHERE service = 'worker' AND route IS NOT DISTINCT FROM \$\d+ AND error_code IS NOT DISTINCT FROM \$\d+ AND created_at > \$\d+::timestamptz \)/);
    const since = row?.params?.find((p) => typeof p === 'string' && /^\d{4}-\d\d-\d\dT/.test(p)) as string;
    const age = before - new Date(since).getTime();
    expect(age).toBeGreaterThanOrEqual(60 * 60_000 - 1000);
    expect(age).toBeLessThanOrEqual(60 * 60_000 + 1000);
  });

  // #490: a per-row verdict is throttled per row, so two different assets capped in the same
  // window both get their row, and only a repeat for the same asset is skipped.
  it('throttleByPayloadKey narrows the throttle to rows with the same payload value', async () => {
    const { db, executed } = fakeDb();
    await recordSystemError(db as never, {
      route: 'bin-av-scan',
      errorCode: 'AV_STORAGE_RETRIES_EXHAUSTED',
      message: 'x',
      payload: { asset_id: 'a1', object_key: 'k1' },
      throttleMs: 60_000,
      throttleByPayloadKey: 'asset_id',
    });
    const [row] = executed;
    expect(row?.text).toMatch(/AND created_at > \$\d+::timestamptz AND payload->>\$\d+ = \$\d+ \)/);
    expect(row?.params).toEqual(expect.arrayContaining(['asset_id', 'a1']));
  });

  it('throttleByPayloadKey without a value in the payload throttles on route and code only', async () => {
    const { db, executed } = fakeDb();
    await recordSystemError(db as never, {
      route: 'bin-av-scan',
      errorCode: 'X',
      message: 'x',
      payload: {},
      throttleMs: 60_000,
      throttleByPayloadKey: 'asset_id',
    });
    expect(executed[0]?.text).toMatch(/NOT EXISTS/);
    expect(executed[0]?.text).not.toMatch(/payload->>/);
  });

  it('never throws, even when the insert fails', async () => {
    const { db } = fakeDb(true);
    await expect(
      recordSystemError(db as never, { route: 'x', errorCode: 'Y', message: 'z' }),
    ).resolves.toBeUndefined();
  });
});

describe('recordWorkerError (#483)', () => {
  it('writes through recordSystemError with the queue/job route and a numeric code as text', async () => {
    const { executed } = fakeDb();
    const err = Object.assign(new Error('boom'), { code: 550 });
    await recordWorkerError({ queueName: 'email', jobId: 7, jobName: 'send', err });
    expect(executed).toHaveLength(1);
    expect(executed[0]?.params).toEqual(expect.arrayContaining(['email/send', '550', 'boom']));
  });
});
