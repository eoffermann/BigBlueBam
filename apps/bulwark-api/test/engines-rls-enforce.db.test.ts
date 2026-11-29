import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * #432: every Bulwark engine, driven through its REAL internal route on the NOSUPERUSER
 * NOBYPASSRLS probe role with BBB_RLS_ENFORCE on, must see the org's rows.
 *
 * The internal routes carry no session, so before the fix nothing bound app.current_org_id for
 * them: extraction answered not_found, the drain found no event, the radar found no deadline,
 * state-reconcile found no obligation, retention purged nothing, the gate rebuilt empty and the
 * re-drive found no stale claim, all reported as success. Each assertion below is on a row the
 * engine can only reach with the org bound (and the cross-org org lists go through the migration
 * 0367 definer functions).
 *
 * The first test proves the probe role really is RLS-bound (an unbound read sees nothing), so a
 * pass here cannot come from a role that bypasses the policies.
 *
 * CI provides DATABASE_URL (superuser, used to seed and inspect) and RLS_PROBE_DATABASE_URL
 * (scripts/ci/create-rls-probe-role.sql). Locally, point both at a throwaway migrated Postgres.
 * Skips without them; fails in CI.
 */

const ADMIN_URL = process.env.DATABASE_URL;
const PROBE_URL = process.env.RLS_PROBE_DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable =
  !!ADMIN_URL && !!PROBE_URL && !ADMIN_URL.includes('test:test@localhost:5432/test') && PROBE_URL !== ADMIN_URL;
const SECRET = 's'.repeat(32);

vi.mock('../src/env.js', () => ({
  env: {
    DATABASE_URL: process.env.RLS_PROBE_DATABASE_URL ?? 'postgres://x@localhost:1/x',
    DATABASE_READ_URL: undefined,
    BBB_RLS_ENFORCE: true,
    NODE_ENV: 'test',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
    REDIS_URL: 'redis://localhost:1',
    BBB_API_INTERNAL_URL: 'http://localhost:1',
    BRAID_API_INTERNAL_URL: 'http://localhost:1',
    BLAST_API_INTERNAL_URL: 'http://localhost:1',
    UPSTREAM_TIMEOUT_MS: 1000,
    LLM_TIMEOUT_MS: 1000,
  },
}));

// Redis (the dispatch gate, the realtime publisher) is replaced by an in-memory stand-in; the
// gate's set is where gate-reconcile's result lands.
const sets = new Map<string, Set<string>>();
vi.mock('ioredis', () => {
  class FakeRedis {
    on() {
      return this;
    }
    async connect() {}
    async quit() {}
    disconnect() {}
    async publish() {
      return 0;
    }
    async del(key: string) {
      sets.delete(key);
      return 1;
    }
    async sadd(key: string, ...members: string[]) {
      const s = sets.get(key) ?? new Set<string>();
      for (const m of members) s.add(m);
      sets.set(key, s);
      return members.length;
    }
  }
  return { default: FakeRedis, Redis: FakeRedis };
});
vi.mock('../src/lib/queue.js', () => ({
  enqueueExtraction: vi.fn(async () => true),
  enqueuePendingExtraction: vi.fn(async () => true),
  enqueueFireOnEvent: vi.fn(async () => true),
  closeBulwarkQueues: vi.fn(async () => {}),
}));
vi.mock('@bigbluebam/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: vi.fn(async () => {}),
}));

if (IN_CI && !usable) {
  describe('bulwark engines under RLS enforce (#432)', () => {
    it('has a superuser DATABASE_URL and a NOBYPASSRLS RLS_PROBE_DATABASE_URL in CI', () => {
      throw new Error('RLS_PROBE_DATABASE_URL / DATABASE_URL missing in CI; see scripts/ci/create-rls-probe-role.sql');
    });
  });
}

(usable ? describe : describe.skip)('bulwark engines under RLS enforce (#432)', () => {
  const admin = postgres(ADMIN_URL ?? 'postgres://x@localhost:1/x', { max: 2, onnotice: () => {} });
  const probe = postgres(PROBE_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const tag = Date.now().toString(36);
  const org = randomUUID();
  const user = randomUUID();
  const contract = randomUUID();
  const staleContract = randomUUID();
  const pendingContract = randomUUID();
  const strandedContract = randomUUID();
  const eventObligation = randomUUID();
  const stateObligation = randomUUID();
  const overdueDeadline = randomUUID();
  const dischargedDeadline = randomUUID();
  const ingestEvent = randomUUID();
  let app: FastifyInstance | undefined;
  let dbModule: typeof import('../src/db/index.js') | undefined;

  beforeAll(async () => {
    await admin`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Travel Bulwark Engines', ${`bulwark-engines-${tag}`})`;
    await admin`INSERT INTO users (id, org_id, email, display_name, password_hash)
                VALUES (${user}, ${org}, ${`skipper-engines-${tag}@gilligantravel.example`}, 'Skipper', 'x')`;
    await admin`INSERT INTO bulwark_contracts (id, organization_id, title, bin_asset_id, created_by)
                VALUES (${contract}, ${org}, 'Lagoon Hut Subcontract', ${randomUUID()}, ${user}),
                       (${staleContract}, ${org}, 'Coconut Supply Agreement', ${randomUUID()}, ${user}),
                       (${pendingContract}, ${org}, 'Raft Charter Amendment', ${randomUUID()}, ${user}),
                       (${strandedContract}, ${org}, 'Signal Fire Lease', ${randomUUID()}, ${user})`;
    // #464: the fourth was registered an hour ago and never extracted (its only job was lost).
    await admin`UPDATE bulwark_contracts SET updated_at = now() - interval '1 hour' WHERE id = ${strandedContract}`;
    // #451: the third contract has a newer document version waiting and no claim held.
    await admin`UPDATE bulwark_contracts
                   SET extraction_pending_doc_hash = ${'c'.repeat(64)}, extraction_pending_at = now() - interval '10 minutes'
                 WHERE id = ${pendingContract}`;
    // The second contract's extraction claim went stale an hour ago (its holder died mid-run).
    await admin`UPDATE bulwark_contracts
                   SET extraction_status = 'running', extraction_claim_token = ${randomUUID()},
                       extraction_claimed_at = now() - interval '1 hour'
                 WHERE id = ${staleContract}`;
    const eventBinding = { source: 'bam', event_type: 'task.completed', entity_filter: { payload_path: 'task.id', equals_contract_field: 'id' } };
    const stateBinding = { source: 'bam', event_type: 'task.overdue', entity_filter: { payload_path: 'task.id', equals_contract_field: 'project_id' } };
    await admin`INSERT INTO bulwark_obligations (id, organization_id, contract_id, dedup_key, obligation_type, title, event_binding, review_status, is_armed)
                VALUES (${eventObligation}, ${org}, ${contract}, ${`k-event-${tag}`}, 'notice', 'Notice of rescue sighting', ${admin.json(eventBinding)}, 'confirmed', true),
                       (${stateObligation}, ${org}, ${contract}, ${`k-state-${tag}`}, 'notice', 'Notice of overdue hut repair', ${admin.json(stateBinding)}, 'confirmed', true)`;
    await admin`INSERT INTO bulwark_notice_deadlines (id, organization_id, obligation_id, contract_id, triggering_event_id, anchor_source, triggered_at, resolved_timezone, due_at, status)
                VALUES (${overdueDeadline}, ${org}, ${eventObligation}, ${contract}, ${randomUUID()}, 'logged_at', now() - interval '10 days', 'UTC', now() - interval '1 day', 'open')`;
    await admin`INSERT INTO bulwark_notice_deadlines (id, organization_id, obligation_id, contract_id, triggering_event_id, anchor_source, triggered_at, resolved_timezone, due_at, status, discharged_at)
                VALUES (${dischargedDeadline}, ${org}, ${eventObligation}, ${contract}, ${randomUUID()}, 'logged_at', now() - interval '500 days', 'UTC', now() - interval '480 days', 'discharged', now() - interval '450 days')`;
    await admin`INSERT INTO bulwark_ingest_events (id, organization_id, source_idempotency_key, source, event_type, logged_at, scope_fields, status)
                VALUES (${ingestEvent}, ${org}, ${`idem-${tag}`}, 'bam', 'task.completed', now(), ${admin.json({ 'task.id': contract })}, 'pending')`;

    const Fastify = (await import('fastify')).default;
    const internalRoutes = (await import('../src/routes/internal.routes.js')).default;
    dbModule = await import('../src/db/index.js');
    const server = Fastify({ logger: false });
    app = server;
    await server.register(internalRoutes, { prefix: '/v1' });
    await server.ready();
  });

  afterAll(async () => {
    await app?.close();
    await admin`DELETE FROM bulwark_waiver_risks WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_notice_deadlines WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_ingest_events WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_obligations WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_extraction_runs WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_contracts WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM bulwark_org_settings WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM users WHERE id = ${user}`.catch(() => {});
    await admin`DELETE FROM organizations WHERE id = ${org}`.catch(() => {});
    await admin.end();
    await probe.end();
    await dbModule?.connection?.end?.();
  });

  const post = (url: string, payload: unknown) =>
    (app as FastifyInstance).inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET },
      payload: JSON.stringify(payload),
    });
  const orgResult = <T>(body: { data: { results: Array<{ org_id: string; result: T | null }> } }): T | null | undefined =>
    body.data.results.find((r) => r.org_id === org)?.result;

  it('the probe role is RLS-bound: with no org bound it sees none of the org rows', async () => {
    expect(await probe`SELECT id FROM bulwark_contracts WHERE organization_id = ${org}`).toHaveLength(0);
    expect(await probe`SELECT id FROM bulwark_obligations WHERE organization_id = ${org}`).toHaveLength(0);
  });

  it('drain-event finds and arms the org event', async () => {
    const res = await post('/v1/internal/drain-event', { org_id: org, ingest_event_id: ingestEvent });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ processed: true, armed_count: 1 });
    const [ev] = await admin`SELECT status FROM bulwark_ingest_events WHERE id = ${ingestEvent}`;
    expect(ev?.status).toBe('processed');
  });

  it('radar-sweep lists the org and marks its overdue deadline missed', async () => {
    const res = await post('/v1/internal/radar-sweep', {});
    expect(res.statusCode).toBe(200);
    expect(orgResult<{ missed: number }>(res.json())?.missed).toBeGreaterThanOrEqual(1);
    const [d] = await admin`SELECT status FROM bulwark_notice_deadlines WHERE id = ${overdueDeadline}`;
    expect(d?.status).toBe('missed');
  });

  it('state-reconcile lists the org and scans its state-bound obligation', async () => {
    const res = await post('/v1/internal/state-reconcile', {});
    expect(res.statusCode).toBe(200);
    expect(orgResult<{ obligations_scanned: number }>(res.json())?.obligations_scanned).toBe(1);
  });

  it('retention lists the org and purges its old discharged deadline', async () => {
    const res = await post('/v1/internal/retention', {});
    expect(res.statusCode).toBe(200);
    expect(orgResult<{ discharged_purged: number }>(res.json())?.discharged_purged).toBe(1);
    expect(await admin`SELECT id FROM bulwark_notice_deadlines WHERE id = ${dischargedDeadline}`).toHaveLength(0);
  });

  it('gate-reconcile rebuilds the org gate from its armed obligations, scoped and across orgs', async () => {
    sets.clear();
    const scoped = await post('/v1/internal/gate-reconcile', { organization_id: org });
    expect(scoped.json().data).toEqual({ orgs: 1, members: 2 });
    sets.clear();
    const all = await post('/v1/internal/gate-reconcile', {});
    expect(all.statusCode).toBe(200);
    expect([...(sets.get(`bulwark:bindings:${org}`) ?? [])].sort()).toEqual(['bam:task.completed', 'bam:task.overdue']);
  });

  it('extraction-redrive lists the org contract whose claim went stale', async () => {
    const res = await post('/v1/internal/extraction-redrive', {});
    expect(res.statusCode).toBe(200);
    const mine = (res.json().data.contracts as Array<{ org_id: string; contract_id: string; reason: string }>).filter(
      (c) => c.org_id === org,
    );
    // #451: the waiting version is found through the 0372 definer function and read in the org.
    expect(mine.map((c) => [c.contract_id, c.reason])).toEqual([
      [staleContract, 'stale_claim'],
      [pendingContract, 'pending_version'],
      // #464: the never-extracted contract is found through the 0376 definer function; the freshly
      // registered one is not (it has not sat untouched long enough).
      [strandedContract, 'stranded_pending'],
    ]);
  });

  it('run-extraction finds the contract, starts a run, and the background run finishes in scope', async () => {
    const res = await post('/v1/internal/run-extraction', {
      org_id: org,
      contract_id: contract,
      source_text: 'Section 12.3: the Subcontractor shall give written notice within 7 days.',
      source_doc_hash: 'a'.repeat(64),
    });
    expect(res.statusCode).toBe(202);
    const runId = res.json().data.run_id as string;
    // The background run binds its own org scope (the request's is released when the route
    // answers); with no AI provider configured it finishes at once, writing the contract status.
    await vi.waitFor(
      async () => {
        const [run] = await admin`SELECT status FROM bulwark_extraction_runs WHERE id = ${runId}`;
        expect(run?.status).toBe('succeeded');
      },
      { timeout: 20_000, interval: 250 },
    );
    const [c] = await admin`SELECT extraction_status, extraction_claim_token FROM bulwark_contracts WHERE id = ${contract}`;
    expect(c).toMatchObject({ extraction_status: 'extracted', extraction_claim_token: null });

    const polled = await post('/v1/internal/extraction-status', { org_id: org, contract_id: contract, run_id: runId });
    expect(polled.statusCode).toBe(200);
    expect(polled.json().data).toMatchObject({ run_id: runId, status: 'succeeded' });
  });
});
