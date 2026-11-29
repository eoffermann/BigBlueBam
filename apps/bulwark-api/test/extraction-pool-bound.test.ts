import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createFakeExtractionDb, type FakeExtractionDb } from './fake-extraction-db.js';

// #450: background extractions each held a pooled, org-bound connection for the whole run, AI
// waits included, and nothing capped how many one process accepted. About 20 concurrent contracts
// took every connection in the pool (max 20) and hung the API.
//
// This drives the REAL run-extraction route and the REAL extraction engine (over the in-memory claim
// model) with a connection pool the size of the cap's input. withOrgScope takes a connection from
// that pool and fails loudly if it is empty. N + 1 contracts start at once while the AI is stalled:
// N start, the extra one gets the retryable 429, no connection is held while the runs wait on the
// AI, the pool never runs out, and a request arriving mid-run still gets a connection.

const SECRET = 's'.repeat(32);
const POOL = 8; // a small pool, so the cap (a quarter of it) is 2

const h = vi.hoisted(() => ({
  x: null as unknown as FakeExtractionDb,
  inUse: 0,
  peak: 0,
  exhausted: 0,
  aiGate: null as null | Promise<void>,
  aiCalls: 0,
}));

vi.mock('../src/env.js', () => ({
  env: { INTERNAL_SERVICE_SECRET: 's'.repeat(32), BULWARK_MAX_CONCURRENT_EXTRACTIONS: 50 },
}));
vi.mock('../src/db/pool-size.js', () => ({ DB_POOL_MAX: 8 }));
vi.mock('../src/db/index.js', () => ({
  db: {
    execute: (q: unknown) => h.x.db.execute(q),
    select: () => h.x.db.select(),
    insert: (t: unknown) => h.x.db.insert(t),
    update: (t: unknown) => h.x.db.update(t),
  },
}));
// One pooled connection per open scope, from a pool of POOL.
vi.mock('../src/db/org-scope.js', () => ({
  withOrgScope: async (_orgId: string, fn: () => Promise<unknown>) => {
    if (h.inUse >= 8) {
      h.exhausted++;
      throw new Error('pool exhausted');
    }
    h.inUse++;
    h.peak = Math.max(h.peak, h.inUse);
    try {
      return await fn();
    } finally {
      h.inUse--;
    }
  },
}));
vi.mock('@bigbluebam/logging', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
vi.mock('../src/services/settings.service.js', () => ({ getSettings: async () => ({ llm_provider_id: 'prov-1' }) }));
vi.mock('../src/services/gate.service.js', () => ({ addBinding: async () => undefined, rebuildGate: vi.fn(), rebuildAllGates: vi.fn() }));
vi.mock('../src/lib/internal-llm.client.js', () => ({
  internalLlmChat: async () => {
    h.aiCalls++;
    await h.aiGate;
    return { content: '[]' };
  },
}));
vi.mock('../src/lib/queue.js', () => ({ enqueuePendingExtraction: async () => true }));
vi.mock('../src/services/ingest.service.js', () => ({ writeIngestEvent: vi.fn() }));
vi.mock('../src/subscriptions/proposal-decided.js', () => ({ handleProposalDecided: vi.fn() }));
vi.mock('../src/services/firing.service.js', () => ({ drainIngestEvent: vi.fn() }));
vi.mock('../src/services/sweeps.service.js', () => ({
  orgsWithBulwarkData: vi.fn(async () => []),
  radarSweep: vi.fn(),
  stateReconcile: vi.fn(),
  retentionSweep: vi.fn(),
}));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: async () => undefined,
}));

const { extractionSlotLimit } = await import('../src/lib/extraction-slots.js');

const ORG = '11111111-1111-4111-8111-111111111111';
const contractId = (i: number) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
const TEXT = 'Section 12.3 Notice. Subcontractor shall give written notice within 7 days. '.repeat(200); // ~3 chunks

describe('bulwark background extractions never exhaust the pool (#450)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    h.x = createFakeExtractionDb();
    const Fastify = (await import('fastify')).default;
    const internalRoutes = (await import('../src/routes/internal.routes.js')).default;
    app = Fastify();
    await app.register(internalRoutes, { prefix: '/v1' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const start = (i: number) =>
    app.inject({
      method: 'POST',
      url: '/v1/internal/run-extraction',
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload: JSON.stringify({ org_id: ORG, contract_id: contractId(i), source_text: TEXT, source_doc_hash: 'a'.repeat(64) }),
    });

  it('caps background runs at a quarter of the pool, even when configured higher', () => {
    expect(extractionSlotLimit(50, POOL)).toBe(2);
    expect(extractionSlotLimit(undefined, 20)).toBe(4);
    expect(extractionSlotLimit(3, 20)).toBe(3);
    expect(extractionSlotLimit(0, 20)).toBe(4);
  });

  it('N + 1 concurrent starts: N run, one gets a retryable 429, and the pool is never exhausted', async () => {
    const N = extractionSlotLimit(50, POOL);
    let openAi!: () => void;
    h.aiGate = new Promise<void>((r) => {
      openAi = r;
    });
    for (let i = 0; i <= N; i++) h.x.fake.claims.set(contractId(i), { token: null, claimedAt: null });

    const answers = await Promise.all(Array.from({ length: N + 1 }, (_, i) => start(i)));
    const codes = answers.map((a) => a.statusCode).sort();
    expect(codes).toEqual([...Array(N).fill(202), 429]);
    const refused = answers.find((a) => a.statusCode === 429);
    expect(refused?.json().error).toMatchObject({ code: 'EXTRACTION_CAPACITY' });
    expect(refused?.headers['retry-after']).toBeDefined();

    // Every started run is now waiting on its first AI call, holding no connection.
    await vi.waitFor(() => expect(h.aiCalls).toBe(N));
    expect(h.inUse).toBe(0);
    // A request that arrives mid-run still gets a connection.
    const status = await app.inject({
      method: 'POST',
      url: '/v1/internal/extraction-redrive',
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload: JSON.stringify({ organization_id: ORG }),
    });
    expect(status.statusCode).toBe(200);

    openAi();
    await vi.waitFor(() => {
      for (let i = 0; i <= N; i++) {
        const c = h.x.fake.claims.get(contractId(i));
        expect(c?.token ?? null).toBeNull();
      }
    });
    expect(h.exhausted).toBe(0);
    expect(h.peak).toBeLessThanOrEqual(N);

    // The slots are free again, so the refused contract starts on its retry.
    h.aiGate = null;
    const refusedIndex = answers.findIndex((a) => a.statusCode === 429);
    const retry = await start(refusedIndex);
    expect(retry.statusCode).toBe(202);
  });
});
