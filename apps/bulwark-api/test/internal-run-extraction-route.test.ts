import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// #426: POST /v1/internal/run-extraction carries the whole contract text. With Fastify's 1 MiB
// default, a large contract was 413'd on every BullMQ retry and never left 'pending'. The route
// now takes the shared BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES, answers 200 in_progress while the
// contract is claimed, and 404s an unknown contract (which the worker does not retry).
// #434: a claimed run answers 202 { status: 'started', run_id } at once and runs in the
// background, in its own org scope; POST /v1/internal/extraction-status reports on it.

const SECRET = 's'.repeat(32);
const beginExtraction = vi.fn();
const extractionRunStatus = vi.fn();
const scopes: string[] = [];

vi.mock('../src/env.js', () => ({ env: { INTERNAL_SERVICE_SECRET: 's'.repeat(32) } }));
vi.mock('../src/services/extraction.service.js', () => ({ beginExtraction, extractionRunStatus }));
vi.mock('../src/services/ingest.service.js', () => ({ writeIngestEvent: vi.fn() }));
vi.mock('../src/subscriptions/proposal-decided.js', () => ({ handleProposalDecided: vi.fn() }));
vi.mock('../src/services/firing.service.js', () => ({ drainIngestEvent: vi.fn() }));
vi.mock('../src/services/sweeps.service.js', () => ({
  orgsWithBulwarkData: vi.fn(async () => []),
  radarSweep: vi.fn(),
  stateReconcile: vi.fn(),
  retentionSweep: vi.fn(),
}));
vi.mock('../src/services/gate.service.js', () => ({ rebuildGate: vi.fn(), rebuildAllGates: vi.fn() }));
vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/db/org-scope.js', () => ({
  withOrgScope: (orgId: string, fn: () => Promise<unknown>) => {
    scopes.push(orgId);
    return fn();
  },
}));
vi.mock('../src/lib/extraction-claim.js', () => ({
  listStaleExtractionClaims: vi.fn(async () => []),
  orgsWithStaleExtractionClaims: vi.fn(async () => []),
  listPendingExtractions: vi.fn(async () => []),
  orgsWithPendingExtractions: vi.fn(async () => []),
}));

const { BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES } = await import('@bigbluebam/shared');

const done = (status: string, run_id: string | null = null) => ({
  started: false,
  result: { status, obligations_extracted: 0, low_confidence_count: 0, run_id },
});

describe('POST /v1/internal/run-extraction (#426, #434)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    const Fastify = (await import('fastify')).default;
    const internalRoutes = (await import('../src/routes/internal.routes.js')).default;
    app = Fastify();
    await app.register(internalRoutes, { prefix: '/v1' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const inject = (url: string, payload: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload,
    });
  const post = (payload: string) => inject('/v1/internal/run-extraction', payload);
  const body = (chars: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ org_id: 'o', contract_id: 'c', source_text: 'x'.repeat(chars), source_doc_hash: 'h', ...extra });

  it('accepts a contract body well over the 1 MiB Fastify default', async () => {
    beginExtraction.mockResolvedValueOnce(done('skipped', 'r'));
    const res = await post(body(5 * 1024 * 1024));
    expect(res.statusCode).toBe(200);
    expect(beginExtraction).toHaveBeenCalledTimes(1);
  });

  it('still refuses a body over the shared limit', async () => {
    const res = await post(body(BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES + 1));
    expect(res.statusCode).toBe(413);
  });

  it('answers 200 in_progress while the contract is claimed, and 404 for an unknown contract', async () => {
    beginExtraction.mockResolvedValueOnce(done('in_progress', 'r-live'));
    const busy = await post(body(10));
    expect(busy.statusCode).toBe(200);
    expect(busy.json().data).toMatchObject({ status: 'in_progress', run_id: 'r-live' });

    beginExtraction.mockResolvedValueOnce(done('not_found'));
    expect((await post(body(10))).statusCode).toBe(404);
  });

  it('#436: answers a retryable 409 EXTRACTION_BUSY while another version holds the claim', async () => {
    beginExtraction.mockResolvedValueOnce({
      started: false,
      result: {
        status: 'busy',
        obligations_extracted: 0,
        low_confidence_count: 0,
        run_id: 'r-v1',
        holder: { chunk_count: 120, last_processed_chunk: 19 },
      },
    });
    const res = await post(body(10));
    expect(res.statusCode).toBe(409);
    // #451: the live run's remaining work, for the worker to size its wait from.
    expect(res.json().error).toMatchObject({
      code: 'EXTRACTION_BUSY',
      details: [{ run_id: 'r-v1', chunk_count: 120, last_processed_chunk: 19, remaining_chunks: 100 }],
    });
  });

  it('answers 202 started at once and runs the extraction in the background, in its own org scope', async () => {
    let release!: () => void;
    const finished = new Promise<void>((r) => {
      release = r;
    });
    const finish = vi.fn(async () => {
      await finished; // the run is still going when the route answers
      return { status: 'succeeded', obligations_extracted: 4, low_confidence_count: 0, run_id: 'r-new' };
    });
    beginExtraction.mockResolvedValueOnce({ started: true, runId: 'r-new', finish });
    scopes.length = 0;
    const res = await post(body(10, { requested_at: '2026-11-29T10:00:00.000Z' }));
    expect(res.statusCode).toBe(202);
    expect(res.json().data).toMatchObject({ status: 'started', run_id: 'r-new' });
    expect(beginExtraction.mock.calls.at(-1)?.[0]).toMatchObject({ requestedAt: new Date('2026-11-29T10:00:00.000Z') });
    // One scope for the start. The background run binds the org per database step itself (#450),
    // so the route opens no scope around it.
    expect(scopes).toEqual(['o']);
    expect(finish).toHaveBeenCalledTimes(1);
    release();
  });

  it('reports a run through extraction-status, and 404s an unknown run', async () => {
    extractionRunStatus.mockResolvedValueOnce({ run_id: 'r', status: 'running', live: true });
    const ok = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: 'o', contract_id: 'c', run_id: 'r' }));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ status: 'running', live: true });

    extractionRunStatus.mockResolvedValueOnce(null);
    const gone = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: 'o', contract_id: 'c', run_id: 'x' }));
    expect(gone.statusCode).toBe(404);

    const bad = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: 'o' }));
    expect(bad.statusCode).toBe(400);
  });
});
