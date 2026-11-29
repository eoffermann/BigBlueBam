import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// #432: the internal engine routes carry no session, so nothing bound app.current_org_id for them
// and under BBB_RLS_ENFORCE=1 every engine read zero rows. Each route now runs its per-org work
// inside withOrgScope(org). This checks, route by route, that the engine runs INSIDE the scope of
// the org it is working on (the DB-backed proof against a NOBYPASSRLS role is
// engines-rls-enforce.db.test.ts).

const SECRET = 's'.repeat(32);
let currentScope: string | null = null;
const scopes: string[] = [];

// The scope the engine observed when it ran.
const seen = (label: string) =>
  vi.fn(async (..._args: unknown[]) => ({ label, scope: currentScope }));

const beginExtraction = vi.fn(async () => ({ started: false, result: { label: 'extraction', scope: currentScope } }));
const extractionRunStatus = seen('status');
const writeIngestEvent = seen('ingest');
const drainIngestEvent = seen('drain');
const radarSweep = seen('radar');
const stateReconcile = seen('reconcile');
const retentionSweep = seen('retention');
const rebuildGate = vi.fn(async () => (currentScope ? 1 : 0));
const handleProposalDecided = seen('proposal');
const listStaleExtractionClaims = vi.fn(async (_db: unknown, orgId: string) =>
  currentScope === orgId ? [{ contract_id: `c-${orgId}`, claimed_at: '2026-11-29T10:00:00.000Z' }] : [],
);

vi.mock('../src/env.js', () => ({ env: { INTERNAL_SERVICE_SECRET: 's'.repeat(32) } }));
vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/db/org-scope.js', () => ({
  withOrgScope: async (orgId: string, fn: () => Promise<unknown>) => {
    scopes.push(orgId);
    const outer = currentScope;
    currentScope = orgId;
    try {
      return await fn();
    } finally {
      currentScope = outer;
    }
  },
}));
vi.mock('../src/services/extraction.service.js', () => ({ beginExtraction, extractionRunStatus }));
vi.mock('../src/services/ingest.service.js', () => ({ writeIngestEvent }));
vi.mock('../src/services/firing.service.js', () => ({ drainIngestEvent }));
vi.mock('../src/subscriptions/proposal-decided.js', () => ({ handleProposalDecided }));
vi.mock('../src/services/sweeps.service.js', () => ({
  orgsWithBulwarkData: vi.fn(async () => ['org-1', 'org-2']),
  radarSweep,
  stateReconcile,
  retentionSweep,
}));
vi.mock('../src/services/gate.service.js', () => ({ rebuildGate, rebuildAllGates: vi.fn() }));
vi.mock('../src/lib/extraction-claim.js', () => ({
  orgsWithStaleExtractionClaims: vi.fn(async () => ['org-1', 'org-2']),
  listStaleExtractionClaims,
  orgsWithPendingExtractions: vi.fn(async () => ['org-3']),
  listPendingExtractions: vi.fn(async (_db: unknown, orgId: string) =>
    currentScope === orgId && orgId === 'org-3'
      ? [{ contract_id: 'p-org-3', doc_hash: 'b'.repeat(64), pending_at: '2026-11-29T10:05:00.000Z' }]
      : [],
  ),
  extractionRunsAlone: vi.fn(async () => false),
  orgsWithStrandedExtractions: vi.fn(async () => ['org-4']),
  listStrandedExtractions: vi.fn(async (_db: unknown, orgId: string) =>
    currentScope === orgId && orgId === 'org-4' ? [{ contract_id: 's-org-4', since: '2026-11-29T09:00:00.000Z' }] : [],
  ),
  recordExtractionNotStarted: vi.fn(async (_db: unknown, orgId: string) => ({
    recorded: currentScope === orgId,
    marked_failed: true,
    cleared_pending_version: true,
  })),
}));

const ORG = '11111111-1111-4111-8111-111111111111';

describe('bulwark internal engine routes bind the org (#432)', () => {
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
  beforeEach(() => {
    scopes.length = 0;
  });

  const post = (url: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload: JSON.stringify(payload),
    });

  it('runs every org of a sweep inside that org', async () => {
    for (const [url, engine] of [
      ['/v1/internal/radar-sweep', radarSweep],
      ['/v1/internal/state-reconcile', stateReconcile],
      ['/v1/internal/retention', retentionSweep],
    ] as const) {
      engine.mockClear();
      const res = await post(url, {});
      expect(res.statusCode).toBe(200);
      const results = res.json().data.results as Array<{ org_id: string; result: { scope: string } }>;
      expect(results.map((r) => [r.org_id, r.result.scope])).toEqual([
        ['org-1', 'org-1'],
        ['org-2', 'org-2'],
      ]);
    }
  });

  it('binds the org of a single-org engine call', async () => {
    const extraction = await post('/v1/internal/run-extraction', {
      org_id: ORG,
      contract_id: '22222222-2222-4222-8222-222222222222',
      source_text: 'text',
      source_doc_hash: 'a'.repeat(64),
    });
    expect(extraction.json().data.scope).toBe(ORG);

    const polled = await post('/v1/internal/extraction-status', { org_id: ORG, contract_id: '22222222-2222-4222-8222-222222222222', run_id: '33333333-3333-4333-8333-333333333333' });
    expect(polled.json().data.scope).toBe(ORG);

    const drain = await post('/v1/internal/drain-event', { org_id: ORG, ingest_event_id: '44444444-4444-4444-8444-444444444444' });
    expect(drain.json().data.scope).toBe(ORG);

    const gate = await post('/v1/internal/gate-reconcile', { organization_id: ORG });
    expect(gate.json().data).toEqual({ orgs: 1, members: 1 });

    const decided = await post('/v1/internal/proposal-decided', { payload: { proposal: { id: 'p' }, org: { id: ORG } } });
    expect(decided.json().data.scope).toBe(ORG);

    // #465: the not-started report writes the contract inside its org.
    const notStarted = await post('/v1/internal/extraction-not-started', {
      org_id: ORG,
      contract_id: '22222222-2222-4222-8222-222222222222',
      reason: 'no_file',
      requested_at: '2026-11-29T10:00:00.000Z',
    });
    expect(notStarted.json().data).toEqual({ recorded: true, marked_failed: true, cleared_pending_version: true });
    // run-extraction opens two: the run-alone read (#463) and the start.
    expect(scopes).toEqual([ORG, ORG, ORG, ORG, ORG, ORG, ORG]);
  });

  it('lists stale extraction claims org by org, inside each org', async () => {
    const res = await post('/v1/internal/extraction-redrive', {});
    expect(res.statusCode).toBe(200);
    expect(res.json().data.contracts).toEqual([
      { org_id: 'org-1', contract_id: 'c-org-1', claimed_at: '2026-11-29T10:00:00.000Z', reason: 'stale_claim' },
      { org_id: 'org-2', contract_id: 'c-org-2', claimed_at: '2026-11-29T10:00:00.000Z', reason: 'stale_claim' },
      // #451: orgs with a waiting document version are listed too, and each is read inside its org.
      { org_id: 'org-3', contract_id: 'c-org-3', claimed_at: '2026-11-29T10:00:00.000Z', reason: 'stale_claim' },
      { org_id: 'org-3', contract_id: 'p-org-3', claimed_at: '2026-11-29T10:05:00.000Z', reason: 'pending_version' },
      // #464: orgs with a contract stranded in pending, read inside the org.
      { org_id: 'org-4', contract_id: 'c-org-4', claimed_at: '2026-11-29T10:00:00.000Z', reason: 'stale_claim' },
      { org_id: 'org-4', contract_id: 's-org-4', claimed_at: '2026-11-29T09:00:00.000Z', reason: 'stranded_pending' },
    ]);
  });

  it('refuses the re-drive route without the internal secret', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/internal/extraction-redrive', payload: {} });
    expect(res.statusCode).toBe(401);
  });
});
