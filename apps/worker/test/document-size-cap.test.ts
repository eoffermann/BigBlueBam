import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createInMemoryStorageDriver, type StorageDriver } from '@bigbluebam/storage';

// #507: the Bulwark, Burn and Bursar extraction jobs read a member's Bin file whole with no size
// cap, so a multi-GB "contract" made the shared worker allocate all of it, and the retries and
// re-drives repeated it. Each now reads through readBinDocument (stat first, refuse over
// WORKER_DOCUMENT_MAX_BYTES, read with a hard byte limit) and ends an oversized file with a reason
// the person sees, without a retry. These run the REAL helper and storage layer over a driver that
// counts what is pulled, so "never buffered" is measured, not assumed.

const execute = vi.fn();
const postBursar = vi.fn();
const postBurn = vi.fn();
vi.mock('../src/utils/org-scope.js', async () =>
  (await import('./fixtures/org-scope-passthrough.js')).orgScopePassthrough());
vi.mock('../src/utils/db.js', () => ({ getDb: () => ({ execute }) }));
vi.mock('../src/jobs/bursar-shared.js', () => ({ postBursar: (...a: unknown[]) => postBursar(...a) }));
vi.mock('../src/jobs/burn-shared.js', () => ({ postBurn: (...a: unknown[]) => postBurn(...a) }));

const storage = await import('../src/utils/storage.js');
const docRead = await import('../src/utils/document-read.js');
const { processBulwarkExtractJob } = await import('../src/jobs/bulwark-extract.job.js');
const { processBurnExtractDeliverablesJob } = await import('../src/jobs/burn-extract-deliverables.job.js');
const { processBursarParseOfferJob } = await import('../src/jobs/bursar-parse-offer.job.js');
const { processBursarDeriveScopeJob } = await import('../src/jobs/bursar-derive-scope.job.js');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const dialect = new PgDialect();
const ORG = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const V1 = '33333333-3333-4333-8333-333333333333';
const CONTRACT = '44444444-4444-4444-8444-444444444444';
const ENGAGEMENT = '55555555-5555-4555-8555-555555555555';
const OFFER = '66666666-6666-4666-8666-666666666666';
const REQUEST = '77777777-7777-4777-8777-777777777777';
const RUN = '88888888-8888-4888-8888-888888888888';
const KEY = `${ORG}/bin/${ASSET}/${V1}/contract.txt`;
const CHUNK = 64 * 1024;
const CAP = 1024 * 1024; // the test's WORKER_DOCUMENT_MAX_BYTES

/** The row every job reads: the Bin version it may read, clean-scanned, in the job's org. */
const binRow = {
  request_id: REQUEST,
  source_format: 'text',
  bin_asset_id: ASSET,
  bin_asset_version_id: V1,
  object_key: KEY,
  content_type: 'text/plain',
  asset_id: ASSET,
  asset_org_id: ORG,
  version_id: V1,
  version_asset_id: ASSET,
  version_scan_status: 'clean',
};

interface Executed {
  text: string;
  params: unknown[];
}
let executed: Executed[] = [];

/**
 * An object of `size` bytes served in CHUNK pieces made on demand (never one Buffer), whose stat
 * and GET report `reportedSize`. Counts the GETs opened and the bytes actually pulled.
 */
function serveObject(size: number, reportedSize = size) {
  const seen = { gets: 0, pulled: 0 };
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    stat: async (key) => ({ key, size: reportedSize, integrity: '', modifiedAt: new Date(), contentType: 'text/plain' }),
    getStream: async () => {
      seen.gets += 1;
      function* gen() {
        for (let off = 0; off < size; off += CHUNK) {
          const n = Math.min(CHUNK, size - off);
          seen.pulled += n;
          yield Buffer.alloc(n, 0x61);
        }
      }
      return { stream: Readable.from(gen(), { objectMode: false, highWaterMark: 1 }), contentType: 'text/plain', size: reportedSize };
    },
  };
  storage.__setWorkerStorageDriverForTests(driver);
  return seen;
}

beforeEach(() => {
  executed = [];
  docRead.__setWorkerDocumentMaxBytesForTests(CAP);
  execute.mockImplementation(async (q: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    const flat = text.replace(/\s+/g, ' ').trim();
    executed.push({ text: flat, params });
    if (/^SELECT/i.test(flat) && /FROM (bulwark_contracts|burn_engagements e|bursar_offers o|bursar_requests r)/.test(flat)) {
      return [binRow];
    }
    return [];
  });
  postBursar.mockResolvedValue({ ok: true, status: 200, data: { data: { status: 'done', done: true } } });
  postBurn.mockResolvedValue({ ok: true, status: 200, data: { data: { status: 'succeeded' } } });
});
afterEach(() => {
  storage.__setWorkerStorageDriverForTests(undefined);
  docRead.__setWorkerDocumentMaxBytesForTests(undefined);
  vi.clearAllMocks();
});

describe('readBinDocument (#507)', () => {
  it('refuses an object over the cap by its stat, without opening a GET', async () => {
    const seen = serveObject(4 * 1024 * 1024 * 1024);
    expect(await docRead.readBinDocument(KEY)).toEqual({ outcome: 'too_large', size: 4 * 1024 * 1024 * 1024, maxBytes: CAP });
    expect(seen.gets).toBe(0);
    expect(seen.pulled).toBe(0);
  });

  it('a size reported too small cannot overrun: the read stops at the first chunk past the cap', async () => {
    const seen = serveObject(100 * CAP, 10);
    const r = await docRead.readBinDocument(KEY);
    expect(r.outcome).toBe('too_large');
    expect(seen.pulled).toBeLessThanOrEqual(CAP + 2 * CHUNK);
  });

  it('reads a document at or under the cap whole', async () => {
    serveObject(CAP);
    const r = await docRead.readBinDocument(KEY);
    expect(r.outcome).toBe('read');
    expect(r.outcome === 'read' && r.buffer.length).toBe(CAP);
  });

  it('a lower per-call cap applies, and a NaN one cannot switch the cap off', async () => {
    serveObject(CAP);
    expect((await docRead.readBinDocument(KEY, { maxBytes: CAP / 2 })).outcome).toBe('too_large');
    serveObject(2 * CAP);
    expect((await docRead.readBinDocument(KEY, { maxBytes: Number.NaN })).outcome).toBe('too_large');
  });

  it('a missing object is missing, not too large', async () => {
    storage.__setWorkerStorageDriverForTests(createInMemoryStorageDriver());
    expect(await docRead.readBinDocument(KEY)).toEqual({ outcome: 'missing' });
  });
});

describe('bulwark-extract with a file over the cap (#507)', () => {
  const job = () => ({
    id: 'j1',
    attemptsMade: 0,
    timestamp: Date.parse('2026-11-29T10:00:00Z'),
    data: { org_id: ORG, contract_id: CONTRACT },
    updateData: vi.fn(),
  });

  it('is never buffered, reports file_too_large on the contract, and ends without a retry', async () => {
    const seen = serveObject(3 * 1024 * 1024 * 1024);
    const post = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { data: { recorded: true, marked_failed: true, cleared_pending_version: true } },
    }));
    await expect(processBulwarkExtractJob(job() as never, logger, { post: post as never, sleep: async () => {} })).resolves.toBeUndefined();
    expect(seen.gets).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    const [path, body] = post.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe('/v1/internal/extraction-not-started');
    expect(body.reason).toBe('file_too_large');
  });

  it('a normal file is read and its text posted to the engine', async () => {
    serveObject(4 * CHUNK);
    const post = vi.fn(async (path: string) =>
      path === '/v1/internal/run-extraction'
        ? { ok: true, status: 200, data: { data: { status: 'skipped', run_id: RUN, obligations_extracted: 0, low_confidence_count: 0 } } }
        : { ok: true, status: 200, data: {} },
    );
    await processBulwarkExtractJob(job() as never, logger, { post: post as never, sleep: async () => {} });
    const start = post.mock.calls.find((c) => c[0] === '/v1/internal/run-extraction') as unknown as [string, { source_text: string }];
    expect(start[1].source_text.length).toBe(4 * CHUNK);
  });
});

describe('burn-extract-deliverables with a file over the cap (#507)', () => {
  const job = () => ({ id: 'j1', attemptsMade: 0, data: { organization_id: ORG, engagement_id: ENGAGEMENT }, updateData: vi.fn() });

  it('is never buffered, records a failed run with the reason, sets rejected_limits, and does not call the engine', async () => {
    const seen = serveObject(3 * 1024 * 1024 * 1024);
    await expect(processBurnExtractDeliverablesJob(job() as never, logger)).resolves.toBeUndefined();
    expect(seen.gets).toBe(0);
    expect(postBurn).not.toHaveBeenCalled();
    const run = executed.find((e) => e.text.startsWith('INSERT INTO burn_extraction_runs'));
    expect(run?.params.some((p) => typeof p === 'string' && /larger than the 1 MiB limit for reading contracts/.test(p))).toBe(true);
    const status = executed.find((e) => e.text.startsWith('UPDATE burn_engagements SET extraction_status = $1'));
    expect(status?.params[0]).toBe('rejected_limits');
  });

  it('a normal file is read and posted to the engine with its size', async () => {
    serveObject(4 * CHUNK);
    await processBurnExtractDeliverablesJob(job() as never, logger);
    expect(postBurn).toHaveBeenCalledTimes(1);
    expect((postBurn.mock.calls[0]![1] as { doc_bytes: number }).doc_bytes).toBe(4 * CHUNK);
  });
});

describe('bursar-parse-offer with a file over the cap (#507)', () => {
  const job = () => ({ id: 'j1', attemptsMade: 0, data: { organization_id: ORG, offer_id: OFFER } });

  it('is never buffered and asks the engine to block the offer with the reason (no bytes sent)', async () => {
    const seen = serveObject(3 * 1024 * 1024 * 1024);
    await processBursarParseOfferJob(job() as never, logger);
    expect(seen.gets).toBe(0);
    expect(postBursar).toHaveBeenCalledTimes(1);
    const body = postBursar.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.document_too_large).toEqual({ max_bytes: CAP });
    expect(body.source_bytes_b64).toBeUndefined();
    expect(body.source_text).toBeUndefined();
  });

  it('a normal file is read and forwarded as bytes', async () => {
    serveObject(4 * CHUNK);
    await processBursarParseOfferJob(job() as never, logger);
    const body = postBursar.mock.calls[0]![1] as Record<string, unknown>;
    expect(Buffer.from(body.source_bytes_b64 as string, 'base64').length).toBe(4 * CHUNK);
    expect(body.document_too_large).toBeUndefined();
  });
});

describe('bursar-derive-scope with a file over the cap (#507)', () => {
  const job = () => ({ id: 'j1', attemptsMade: 0, data: { organization_id: ORG, request_id: REQUEST, run_id: RUN } });

  it('is never buffered and asks the engine to fail the run with the reason (empty text)', async () => {
    const seen = serveObject(3 * 1024 * 1024 * 1024);
    await processBursarDeriveScopeJob(job() as never, logger);
    expect(seen.gets).toBe(0);
    expect(postBursar).toHaveBeenCalledTimes(1);
    const body = postBursar.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.document_too_large).toEqual({ max_bytes: CAP });
    expect(body.source_text).toBe('');
  });

  it('a normal file is read and its text sent to the engine', async () => {
    serveObject(4 * CHUNK);
    await processBursarDeriveScopeJob(job() as never, logger);
    const body = postBursar.mock.calls[0]![1] as Record<string, unknown>;
    expect((body.source_text as string).length).toBe(4 * CHUNK);
    expect(body.document_too_large).toBeUndefined();
  });
});
