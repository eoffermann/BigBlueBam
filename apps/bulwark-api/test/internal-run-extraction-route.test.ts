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
  orgsWithStrandedExtractions: vi.fn(async () => []),
  listStrandedExtractions: vi.fn(async () => []),
  recordExtractionNotStarted: vi.fn(),
  extractionRunsAlone: (_db: unknown, _org: string, contractId: string) => Promise.resolve(aloneContracts.has(contractId)),
}));
const aloneContracts = new Set<string>();

const { BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES } = await import('@bigbluebam/shared');

const ORG = '11111111-1111-4111-8111-111111111111';
const CONTRACT = '22222222-2222-4222-8222-222222222222';
const RUN = '33333333-3333-4333-8333-333333333333';
const OTHER_RUN = '44444444-4444-4444-8444-444444444444';
const OTHER_CONTRACT = '55555555-5555-4555-8555-555555555555';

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
    JSON.stringify({ org_id: ORG, contract_id: CONTRACT, source_text: 'x'.repeat(chars), source_doc_hash: 'a'.repeat(64), ...extra });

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
    beginExtraction.mockResolvedValueOnce({ started: true, runId: 'r-new', finish, interrupt: vi.fn(async () => true) });
    scopes.length = 0;
    const res = await post(body(10, { requested_at: '2026-11-29T10:00:00.000Z' }));
    expect(res.statusCode).toBe(202);
    expect(res.json().data).toMatchObject({ status: 'started', run_id: 'r-new' });
    expect(beginExtraction.mock.calls.at(-1)?.[0]).toMatchObject({ requestedAt: new Date('2026-11-29T10:00:00.000Z') });
    // One scope for the run-alone read (#463) and one for the start. The background run binds the
    // org per database step itself (#450), so the route opens no scope around it.
    expect(scopes).toEqual([ORG, ORG]);
    expect(finish).toHaveBeenCalledTimes(1);
    release();
  });

  it('reports a run through extraction-status, and 404s an unknown run', async () => {
    extractionRunStatus.mockResolvedValueOnce({ run_id: 'r', status: 'running', live: true });
    const ok = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: ORG, contract_id: CONTRACT, run_id: RUN }));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ status: 'running', live: true });

    extractionRunStatus.mockResolvedValueOnce(null);
    const gone = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: ORG, contract_id: CONTRACT, run_id: OTHER_RUN }));
    expect(gone.statusCode).toBe(404);

    const bad = await inject('/v1/internal/extraction-status', JSON.stringify({ org_id: ORG }));
    expect(bad.statusCode).toBe(400);
  });

  it('#456: a malformed body is a 400 VALIDATION_ERROR naming the field, on every internal route, and starts nothing', async () => {
    beginExtraction.mockClear();
    scopes.length = 0;
    const cases: Array<[string, unknown, string]> = [
      ['/v1/internal/run-extraction', { org_id: 'not-a-uuid', contract_id: CONTRACT, source_text: 'x', source_doc_hash: 'a'.repeat(64) }, 'org_id'],
      ['/v1/internal/run-extraction', { org_id: ORG, contract_id: CONTRACT, source_text: 'x', source_doc_hash: 'h' }, 'source_doc_hash'],
      ['/v1/internal/extraction-status', { org_id: ORG, contract_id: CONTRACT, run_id: 'r' }, 'run_id'],
      ['/v1/internal/drain-event', { org_id: "o'; drop", ingest_event_id: RUN }, 'org_id'],
      ['/v1/internal/radar-sweep', { organization_id: 'nope' }, 'organization_id'],
      ['/v1/internal/state-reconcile', { organization_id: 'nope' }, 'organization_id'],
      ['/v1/internal/gate-reconcile', { organization_id: 'nope' }, 'organization_id'],
      ['/v1/internal/retention', { organization_id: 'nope' }, 'organization_id'],
      ['/v1/internal/extraction-redrive', { organization_id: 'nope' }, 'organization_id'],
      ['/v1/internal/extraction-not-started', { org_id: ORG, contract_id: CONTRACT, reason: 'bored', requested_at: '2026-11-29T10:00:00.000Z' }, 'reason'],
      ['/v1/internal/extraction-not-started', { org_id: ORG, contract_id: CONTRACT, reason: 'no_file' }, 'requested_at'],
      ['/v1/internal/proposal-decided', { org_id: 'nope', payload: {} }, 'org_id'],
    ];
    for (const [url, payload, field] of cases) {
      const res = await inject(url, JSON.stringify(payload));
      expect(res.statusCode, url).toBe(400);
      const error = res.json().error;
      expect(error.code, url).toBe('VALIDATION_ERROR');
      expect(error.request_id, url).toEqual(expect.any(String));
      expect((error.details as Array<{ path: string }>).map((d) => d.path), url).toContain(field);
    }
    expect(beginExtraction).not.toHaveBeenCalled();
    expect(scopes).toEqual([]); // no malformed org id ever reached an org scope (set_config)
  });

  it('#463: a contract confined to running alone waits (429) while another run is going, then starts alone', async () => {
    const gate = deferred();
    beginExtraction.mockResolvedValueOnce({
      started: true,
      runId: 'r-other',
      finish: vi.fn(async () => {
        await gate.promise;
        return { status: 'succeeded', obligations_extracted: 0, low_confidence_count: 0, run_id: 'r-other' };
      }),
      interrupt: vi.fn(async () => true),
    });
    expect((await post(body(10, { contract_id: OTHER_CONTRACT }))).statusCode).toBe(202);

    aloneContracts.add(CONTRACT);
    beginExtraction.mockClear();
    const refused = await post(body(10));
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe('EXTRACTION_CAPACITY');
    expect(beginExtraction).not.toHaveBeenCalled();

    gate.resolve();
    beginExtraction.mockImplementation(async () => done('skipped', 'r'));
    await vi.waitFor(async () => {
      expect((await post(body(10))).statusCode).toBe(200);
    });
    beginExtraction.mockReset();
    aloneContracts.delete(CONTRACT);
  });

  it('#463: on SIGTERM every in-flight run is interrupted and new starts are refused', async () => {
    const interrupt = vi.fn(async () => true);
    beginExtraction.mockResolvedValueOnce({
      started: true,
      runId: 'r-mid',
      finish: vi.fn(() => new Promise(() => {})), // mid-chunk when the signal lands
      interrupt,
    });
    expect((await post(body(10))).statusCode).toBe(202);

    const { stopBackgroundExtractions } = await import('../src/routes/internal.routes.js');
    expect(await stopBackgroundExtractions(1_000)).toEqual({ interrupted: 1, pending: 0 });
    expect(interrupt).toHaveBeenCalledTimes(1);

    beginExtraction.mockClear();
    const after = await post(body(10));
    expect(after.statusCode).toBe(429); // retryable: the worker defers and another replica takes it
    expect(beginExtraction).not.toHaveBeenCalled();
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
