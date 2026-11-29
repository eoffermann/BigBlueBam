import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';

/**
 * #432 (bursar-api, the same gap as Bulwark): every org-iterating Bursar sweep first lists its
 * orgs with a cross-org read. On the NOSUPERUSER NOBYPASSRLS probe role a plain SELECT sees no
 * bursar_* row with no org bound, so the lists were empty and every sweep did nothing. The lists
 * now come from the migration 0369 definer functions.
 *
 * Checks the probe role really is RLS-bound, that the settings enumerator (retention, weekly
 * digest) lists a seeded org on it, and that every enumerator runs on it, including the reaper's
 * through bursar-api's own db.
 *
 * CI provides DATABASE_URL (superuser, to seed) and RLS_PROBE_DATABASE_URL
 * (scripts/ci/create-rls-probe-role.sql). Skips without them; fails in CI.
 */

// bursar-api has no vitest config, so the 5 s / 10 s defaults would apply; a DB round-trip plus
// loading the db module can exceed them on a loaded runner.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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
  describe('bursar engine org enumerators under RLS (#432)', () => {
    it('has a superuser DATABASE_URL and a NOBYPASSRLS RLS_PROBE_DATABASE_URL in CI', () => {
      throw new Error('RLS_PROBE_DATABASE_URL / DATABASE_URL missing in CI; see scripts/ci/create-rls-probe-role.sql');
    });
  });
}

(usable ? describe : describe.skip)('bursar engine org enumerators under RLS (#432)', () => {
  const admin = postgres(ADMIN_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const probe = postgres(PROBE_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const tag = Date.now().toString(36);
  const org = randomUUID();
  let dbModule: typeof import('../src/db/index.js') | undefined;

  beforeAll(async () => {
    await admin`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Travel Bursar Engines', ${`bursar-engines-${tag}`})`;
    await admin`INSERT INTO bursar_org_settings (organization_id) VALUES (${org})`;
    dbModule = await import('../src/db/index.js');
  });

  afterAll(async () => {
    await admin`DELETE FROM bursar_org_settings WHERE organization_id = ${org}`.catch(() => {});
    await admin`DELETE FROM organizations WHERE id = ${org}`.catch(() => {});
    await admin.end();
    await probe.end();
    await dbModule?.connection?.end?.();
  });

  it('the probe role is RLS-bound: an unbound cross-org read sees none of the org rows', async () => {
    expect(await probe`SELECT organization_id FROM bursar_org_settings WHERE organization_id = ${org}`).toHaveLength(0);
  });

  it('the settings-driven sweeps list the org on the probe role', async () => {
    const found = await probe`SELECT bursar_settings_org_ids() AS organization_id`;
    expect(found.map((r) => r.organization_id)).toContain(org);
  });

  it('the reaper enumerator runs through bursar-api db on the probe role', async () => {
    const { listOrgsWithStaleWork } = await import('../src/services/engines/reaper.store.js');
    expect(Array.isArray(await listOrgsWithStaleWork())).toBe(true);
  });

  it('the other enumerators run on the probe role', async () => {
    for (const q of [
      probe`SELECT bursar_pending_spend_org_ids(10) AS organization_id`,
      probe`SELECT bursar_renewal_org_ids() AS organization_id`,
      probe`SELECT bursar_stale_work_org_ids(600000) AS organization_id`,
      probe`SELECT bursar_open_mismatch_org_ids() AS organization_id`,
      probe`SELECT bursar_pending_draft_org_ids() AS organization_id`,
    ]) {
      expect(Array.isArray(await q)).toBe(true);
    }
  });
});
