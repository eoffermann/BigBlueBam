import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// #426: POST /v1/internal/run-extraction carries the whole contract text. With Fastify's 1 MiB
// default, a large contract was 413'd on every BullMQ retry and never left 'pending'. The route
// now takes the shared BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES, answers 200 in_progress while the
// contract is claimed, and 404s an unknown contract (which the worker does not retry).

const SECRET = 's'.repeat(32);
const runExtraction = vi.fn();

vi.mock('../src/env.js', () => ({ env: { INTERNAL_SERVICE_SECRET: 's'.repeat(32) } }));
vi.mock('../src/services/extraction.service.js', () => ({ runExtraction }));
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
vi.mock('../src/db/org-scope.js', () => ({ withOrgScope: (_orgId: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('../src/lib/extraction-claim.js', () => ({
  listStaleExtractionClaims: vi.fn(async () => []),
  orgsWithStaleExtractionClaims: vi.fn(async () => []),
}));

const { BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES } = await import('@bigbluebam/shared');

describe('POST /v1/internal/run-extraction (#426)', () => {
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

  const post = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/internal/run-extraction',
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload,
    });
  const body = (chars: number) =>
    JSON.stringify({ org_id: 'o', contract_id: 'c', source_text: 'x'.repeat(chars), source_doc_hash: 'h' });

  it('accepts a contract body well over the 1 MiB Fastify default', async () => {
    runExtraction.mockResolvedValueOnce({ status: 'succeeded', obligations_extracted: 3, low_confidence_count: 0, run_id: 'r' });
    const res = await post(body(5 * 1024 * 1024));
    expect(res.statusCode).toBe(200);
    expect(runExtraction).toHaveBeenCalledTimes(1);
  });

  it('still refuses a body over the shared limit', async () => {
    const res = await post(body(BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES + 1));
    expect(res.statusCode).toBe(413);
  });

  it('answers 200 in_progress while the contract is claimed, and 404 for an unknown contract', async () => {
    runExtraction.mockResolvedValueOnce({ status: 'in_progress', obligations_extracted: 0, low_confidence_count: 0, run_id: null });
    const busy = await post(body(10));
    expect(busy.statusCode).toBe(200);
    expect(busy.json().data.status).toBe('in_progress');

    runExtraction.mockResolvedValueOnce({ status: 'not_found', obligations_extracted: 0, low_confidence_count: 0, run_id: null });
    expect((await post(body(10))).statusCode).toBe(404);
  });
});
