import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { DelayedError } from 'bullmq';

// #500: a SOW whose Bin virus scan stayed pending longer than the job's retries made the job give
// up with no run row and no reason, and nothing re-queued it once the scan finished. A pending
// scan is now a deferral that spends no attempt and marks the engagement `awaiting_scan`; a job
// that still gives up leaves it `awaiting_scan` for burn-api's claim-reap re-drive (tested in
// apps/burn-api/test/extraction-redrive.test.ts), and the re-driven job extracts once the file is
// clean. An infected or failed scan, and a job that gave up before the engine ran, record a
// `failed` run with a plain-language reason the engagement page shows.

const ORG = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const V1 = '33333333-3333-4333-8333-333333333333';
const ENGAGEMENT = '66666666-6666-4666-8666-666666666666';

/** A tiny stand-in for the rows the job reads and writes, keyed on the SQL it sends. */
const db = vi.hoisted(() => ({
  scan: 'pending' as string | null,
  status: 'pending',
  extractedAt: null as string | null,
  runs: [] as Array<{ status: string; error: string | null }>,
  statements: [] as string[],
}));

type Chunk = { value?: string[] } | unknown;
function textOf(q: { queryChunks?: Chunk[] }): string {
  return (q.queryChunks ?? [])
    .map((c) => (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value) ? (c as { value: string[] }).value.join('') : '$'))
    .join('');
}
function paramsOf(q: { queryChunks?: Chunk[] }): unknown[] {
  return (q.queryChunks ?? []).filter((c) => !(c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)));
}

const execute = vi.fn(async (q: { queryChunks?: Chunk[] }) => {
  const text = textOf(q).replace(/\s+/g, ' ');
  db.statements.push(text);
  const params = paramsOf(q);
  if (text.includes('FROM burn_engagements e LEFT JOIN bin_assets')) {
    return [
      {
        bin_asset_id: ASSET,
        object_key: `${ORG}/bin/${ASSET}/${V1}/sow.txt`,
        content_type: 'text/plain',
        asset_id: ASSET,
        asset_org_id: ORG,
        version_id: V1,
        version_asset_id: ASSET,
        version_scan_status: db.scan,
      },
    ];
  }
  if (text.includes('SET extraction_status = $, updated_at = now()') && text.includes('extraction_status NOT IN ($, $)')) {
    // The statuses are bound from the shared BurnExtractionStatus enum (#503).
    const [toStatus, , , ...notIn] = params as string[];
    if (!notIn.includes(db.status)) db.status = toStatus as string;
    return [];
  }
  if (text.includes('CASE WHEN extracted_at IS NOT NULL')) {
    const [extracted, pending, , , ...from] = params as string[];
    if (from.includes(db.status)) db.status = (db.extractedAt ? extracted : pending) as string;
    return [];
  }
  if (text.includes('INSERT INTO burn_extraction_runs')) {
    const reason = params[2] as string;
    const latest = db.runs[db.runs.length - 1];
    if (!(latest && latest.status === 'failed' && latest.error === reason)) db.runs.push({ status: 'failed', error: reason });
    return [];
  }
  if (text.includes('UPDATE burn_engagements SET extraction_status = $')) {
    db.status = params[0] as string;
    return [];
  }
  if (text.includes('UPDATE burn_extraction_runs')) {
    const open = [...db.runs].reverse().find((r) => r.status === 'running' || r.status === 'partial');
    if (!open) return [];
    open.status = 'failed';
    open.error = params[0] as string;
    return [{ id: 'run-1' }];
  }
  if (text.includes('SELECT extraction_status FROM burn_engagements')) return [{ extraction_status: db.status }];
  throw new Error(`unexpected SQL: ${text}`);
});

const getObjectBuffer = vi.fn();
const postBurn = vi.fn();
vi.mock('../src/utils/org-scope.js', async () =>
  (await import('./fixtures/org-scope-passthrough.js')).orgScopePassthrough());
vi.mock('../src/utils/db.js', () => ({ getDb: () => ({ execute }) }));
vi.mock('../src/utils/document-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/document-read.js')>()),
  readBinDocument: (await import('./fixtures/document-read-over-buffer.js')).readBinDocumentOver((k) => getObjectBuffer(k)),
}));
vi.mock('../src/jobs/burn-shared.js', () => ({ postBurn: (...a: unknown[]) => postBurn(...a) }));

const { processBurnExtractDeliverablesJob, burnExtractDeliverablesDlq, BURN_SCAN_WAIT_WINDOW_MS, scanRecheckDelayMs } =
  await import('../src/jobs/burn-extract-deliverables.job.js');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

function makeJob(extra: Record<string, unknown> = {}) {
  const job = {
    id: 'j1',
    attemptsMade: 0,
    data: { organization_id: ORG, engagement_id: ENGAGEMENT, ...extra } as Record<string, unknown>,
    updateData: vi.fn(async (d: Record<string, unknown>) => {
      job.data = d;
    }),
    moveToDelayed: vi.fn(async () => {}),
  };
  return job;
}

beforeEach(() => {
  db.scan = 'pending';
  db.status = 'pending';
  db.extractedAt = null;
  db.runs = [];
  db.statements = [];
  getObjectBuffer.mockResolvedValue(Buffer.from('Deliverable 1: Lagoon hut, 4,000 USD.'));
  postBurn.mockResolvedValue({ ok: true, status: 200, data: { data: { status: 'succeeded' } } });
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('burn-extract-deliverables while the SOW waits for its virus scan (#500)', () => {
  it('defers without spending an attempt, marks the engagement awaiting_scan, and reads nothing', async () => {
    const job = makeJob();
    const before = Date.now();
    await expect(processBurnExtractDeliverablesJob(job as never, logger, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(db.status).toBe('awaiting_scan');
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [until, token] = job.moveToDelayed.mock.calls[0] as unknown as [number, string];
    expect(token).toBe('tok');
    expect(until - before).toBeGreaterThanOrEqual(scanRecheckDelayMs(0));
    expect(job.data.scan_deferrals).toBe(1);
    expect(typeof job.data.scan_wait_since).toBe('number');
    expect(getObjectBuffer).not.toHaveBeenCalled();
    expect(postBurn).not.toHaveBeenCalled();
    expect(db.runs).toHaveLength(0);

    // The next check backs off further, and the stretch keeps its start time.
    const since = job.data.scan_wait_since;
    await expect(processBurnExtractDeliverablesJob(job as never, logger, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(job.data.scan_deferrals).toBe(2);
    expect(job.data.scan_wait_since).toBe(since);
    expect(scanRecheckDelayMs(1)).toBeGreaterThan(scanRecheckDelayMs(0));
    expect(scanRecheckDelayMs(50)).toBe(5 * 60_000);
  });

  it('past the wait window it spends one attempt (an ordinary retry) and starts a fresh stretch', async () => {
    const job = makeJob({ scan_wait_since: Date.now() - BURN_SCAN_WAIT_WINDOW_MS - 1, scan_deferrals: 40 });
    const err = await processBurnExtractDeliverablesJob(job as never, logger, 'tok').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DelayedError);
    expect(String((err as Error).message)).toMatch(/still waiting for its virus scan/);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(job.data.scan_wait_since).toBeUndefined();
    expect(job.data.scan_deferrals).toBeUndefined();
    expect(db.status).toBe('awaiting_scan');
  });

  it('a job that gives up while the scan is pending leaves the engagement awaiting_scan with no failed run', async () => {
    db.status = 'awaiting_scan';
    await burnExtractDeliverablesDlq(
      { organization_id: ORG, engagement_id: ENGAGEMENT },
      new Error('burn-extract-deliverables: the Bin file is still waiting for its virus scan after 360 min'),
      logger,
    );
    expect(db.status).toBe('awaiting_scan');
    expect(db.runs).toHaveLength(0);
  });

  it('the re-driven job extracts once the scan comes back clean', async () => {
    db.status = 'awaiting_scan';
    db.scan = 'clean';
    await processBurnExtractDeliverablesJob(makeJob() as never, logger, 'tok');
    expect(db.status).toBe('pending');
    expect(getObjectBuffer).toHaveBeenCalledTimes(1);
    expect(postBurn).toHaveBeenCalledTimes(1);
    expect(postBurn.mock.calls[0]?.[0]).toBe('/v1/internal/run-extraction');
  });

  it('an engagement that already had a ledger goes back to extracted when the new version is clean', async () => {
    db.status = 'awaiting_scan';
    db.extractedAt = '2026-11-01T00:00:00.000Z';
    db.scan = 'clean';
    await processBurnExtractDeliverablesJob(makeJob() as never, logger, 'tok');
    expect(db.status).toBe('extracted');
  });
});

describe('burn-extract-deliverables records why there is no ledger (#500)', () => {
  it('an infected SOW records a failed run with the reason and marks the engagement not_clean', async () => {
    db.scan = 'infected';
    await processBurnExtractDeliverablesJob(makeJob() as never, logger, 'tok');
    expect(db.status).toBe('not_clean');
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]).toMatchObject({ status: 'failed' });
    expect(db.runs[0]?.error).toMatch(/flagged by the virus scan/);
    expect(getObjectBuffer).not.toHaveBeenCalled();
    expect(postBurn).not.toHaveBeenCalled();
  });

  it('a failed scan says so, and running again on the same file adds no second run', async () => {
    db.scan = 'error';
    await processBurnExtractDeliverablesJob(makeJob() as never, logger, 'tok');
    await processBurnExtractDeliverablesJob(makeJob() as never, logger, 'tok');
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]?.error).toMatch(/virus scan of the contract file failed/);
    // The insert carries its own guard against repeating the latest run's reason.
    const insert = db.statements.find((s) => s.includes('INSERT INTO burn_extraction_runs')) ?? '';
    expect(insert).toMatch(/ORDER BY r\.started_at DESC LIMIT 1/);
  });

  it('a job that gave up before the engine ran records a failed run with the reason', async () => {
    await burnExtractDeliverablesDlq(
      { organization_id: ORG, engagement_id: ENGAGEMENT },
      new Error('burn-extract-deliverables: object not readable: sow.txt'),
      logger,
    );
    expect(db.status).toBe('failed');
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]?.error).toMatch(/could not start after several tries .*object not readable/);
  });

  it('a give-up after the engine started still flips that run, and adds no second one', async () => {
    db.runs = [{ status: 'partial', error: null }];
    await burnExtractDeliverablesDlq({ organization_id: ORG, engagement_id: ENGAGEMENT }, new Error('throttled'), logger);
    expect(db.runs).toEqual([{ status: 'failed', error: 'throttled' }]);
  });
});
