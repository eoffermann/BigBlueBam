import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';

/**
 * #432 (burn-api, the same gap as Bulwark): every org-iterating Burn sweep first lists its orgs
 * with a cross-org read. On the NOSUPERUSER NOBYPASSRLS probe role a plain SELECT sees no burn_*
 * row with no org bound, so the list was empty and every sweep did nothing. The lists now come
 * from the migration 0368 definer functions, and the per-org settings reads run in runInOrgScope.
 *
 * Runs allBurnOrgIds (the real enumerator, through burn-api's db on the probe role) and the
 * attribution drain's org list, and checks the probe role really is RLS-bound first.
 *
 * CI provides DATABASE_URL (superuser, to seed) and RLS_PROBE_DATABASE_URL
 * (scripts/ci/create-rls-probe-role.sql). Skips without them; fails in CI.
 */

const ADMIN_URL = process.env.DATABASE_URL;
const PROBE_URL = process.env.RLS_PROBE_DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable =
  !!ADMIN_URL && !!PROBE_URL && !ADMIN_URL.includes('test:test@localhost:5432/test') && PROBE_URL !== ADMIN_URL;

vi.mock('../src/env.js', () => ({
  env: {
    DATABASE_URL: process.env.RLS_PROBE_DATABASE_URL ?? 'postgres://x@localhost:1/x',
    DATABASE_READ_URL: undefined,
    BBB_RLS_ENFORCE: true,
    NODE_ENV: 'test',
  },
}));

if (IN_CI && !usable) {
  describe('burn engine org enumerators under RLS (#432)', () => {
    it('has a superuser DATABASE_URL and a NOBYPASSRLS RLS_PROBE_DATABASE_URL in CI', () => {
      throw new Error('RLS_PROBE_DATABASE_URL / DATABASE_URL missing in CI; see scripts/ci/create-rls-probe-role.sql');
    });
  });
}

(usable ? describe : describe.skip)('burn engine org enumerators under RLS (#432)', () => {
  const admin = postgres(ADMIN_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const probe = postgres(PROBE_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const tag = Date.now().toString(36);
  const org = randomUUID();
  const user = randomUUID();
  const engagement = randomUUID();
  let dbModule: typeof import('../src/db/index.js') | undefined;

  beforeAll(async () => {
    await admin`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Travel Burn Engines', ${`burn-engines-${tag}`})`;
    await admin`INSERT INTO users (id, org_id, email, display_name, password_hash)
                VALUES (${user}, ${org}, ${`skipper-burn-${tag}@gilligantravel.example`}, 'Skipper', 'x')`;
    await admin`INSERT INTO burn_engagements (id, organization_id, title, chain_root_id, created_by)
                VALUES (${engagement}, ${org}, 'Lagoon Hut Build SOW', ${engagement}, ${user})`;
    await admin`INSERT INTO burn_ingest_events (organization_id, source_idempotency_key, source, event_type)
                VALUES (${org}, ${`idem-${tag}`}, 'bam', 'task.completed')`;
    dbModule = await import('../src/db/index.js');
  });

  afterAll(async () => {
    await admin`DELETE FROM burn_ingest_events WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM burn_engagements WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM users WHERE id = ${user}`.catch(() => {});
    await admin`DELETE FROM organizations WHERE id = ${org}`.catch(() => {});
    await admin.end();
    await probe.end();
    await dbModule?.connection?.end?.();
  });

  it('the probe role is RLS-bound: an unbound cross-org read sees none of the org rows', async () => {
    expect(await probe`SELECT DISTINCT organization_id FROM burn_engagements WHERE organization_id = ${org}`).toHaveLength(0);
  });

  it('allBurnOrgIds lists the org on the probe role', async () => {
    const { allBurnOrgIds } = await import('../src/services/engines/rollup.engine.js');
    expect(await allBurnOrgIds()).toContain(org);
  });

  it('the attribution drain lists the org with a pending ingest event', async () => {
    const found = await probe`SELECT burn_pending_ingest_org_ids(1000000) AS organization_id`;
    expect(found.map((r) => r.organization_id)).toContain(org);
  });
});
