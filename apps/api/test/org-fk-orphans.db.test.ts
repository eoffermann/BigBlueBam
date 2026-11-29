import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { countOrgFkColumns, findOrgFkOrphans } from '../../../scripts/lib/org-fk-orphans.mjs';

/**
 * #466: no row may reference an organization that does not exist, across every single-column FK
 * to organizations(id). A live FK cannot produce one; Bastion's DB test cleanup once disabled the
 * cascades (session_replication_role = replica) and left 211 orphan rows behind, and the Bulwark
 * radar sweep then failed on a missing org every 15 minutes. This checks whatever the database
 * holds when it runs (in CI, after the suites the shard ran before it); bastion-api's db
 * globalSetup teardown runs the same check after its own suites. The query lives in
 * scripts/lib/org-fk-orphans.mjs.
 *
 * Needs DATABASE_URL on a migrated, disposable database (vitest.db-policy.mjs); skips without it,
 * fails in CI.
 */

const DB_URL = process.env.DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable = !!DB_URL && !DB_URL.includes('test:test@localhost:5432/test');

/** Thrown to roll back the probe transaction. */
class RollbackProbe extends Error {}

if (!usable) console.warn('[api/org-fk-orphans] SKIPPING: DATABASE_URL is not set. Point it at a migrated database.');

if (IN_CI && !usable) {
  describe('no row references a missing organization (#466)', () => {
    it('has a DATABASE_URL in CI', () => {
      throw new Error('DATABASE_URL missing in CI');
    });
  });
}

(usable ? describe : describe.skip)('no row references a missing organization (#466)', () => {
  const sql = postgres(DB_URL ??'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });

  afterAll(async () => {
    await sql.end();
  });

  it('covers the FK columns into organizations (the check is not blind)', async () => {
    // Dozens of apps reference organizations; a handful would mean the discovery query broke.
    expect(await countOrgFkColumns(sql)).toBeGreaterThan(50);
  });

  it('finds no orphan row in any of them', async () => {
    expect(await findOrgFkOrphans(sql)).toEqual([]);
  });

  it('would see an orphan written behind the FK (the check is not vacuous)', async () => {
    await sql.begin(async (raw) => {
      const tx = raw as unknown as postgres.Sql;
      const [o] = await tx`INSERT INTO organizations (name, slug)
                           VALUES ('Orphan Probe', ${`orphan-probe-${Date.now().toString(36)}`}) RETURNING id`;
      const org = o!.id as string;
      await tx`INSERT INTO bursar_org_settings (organization_id) VALUES (${org})`;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM organizations WHERE id = ${org}`;
      const found = await findOrgFkOrphans(tx);
      expect(found).toContainEqual({ table: 'bursar_org_settings', column: 'organization_id', count: 1 });
      // Never commit the orphan.
      throw new RollbackProbe();
    }).catch((err: unknown) => {
      if (!(err instanceof RollbackProbe)) throw err;
    });
  });
});
