import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';

/**
 * #466: the SECURITY DEFINER org enumerators (migrations 0367 bulwark, 0368 burn, 0369 bursar,
 * 0371 worker jobs; redefined by 0375) return only org ids that exist in organizations and are not
 * soft-deleted. An orphan bulwark_ingest_events row once made the Bulwark radar sweep fail on a
 * missing org's FK every 15 minutes.
 *
 * Checked where it is consumed: the functions the sweeps call, on a row whose org is missing (an
 * orphan written behind the FK, rolled back) and on a soft-deleted org. Every enumerator is also
 * checked to join organizations with deleted_at IS NULL, so one added later cannot skip it.
 *
 * Needs DATABASE_URL (superuser) on a migrated, disposable database (vitest.db-policy.mjs); skips
 * without it, fails in CI.
 */

const DB_URL = process.env.DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable = !!DB_URL && !DB_URL.includes('test:test@localhost:5432/test');

/** Thrown to roll back a probe transaction. */
class RollbackProbe extends Error {}

/** Every org enumerator: the sweep-facing org-id lists and the two single-row org lookups. */
const ENUMERATORS = [
  'bulwark_engine_org_ids',
  'bulwark_armed_org_ids',
  'bulwark_stale_extraction_org_ids',
  'burn_engine_org_ids',
  'burn_pending_ingest_org_ids',
  'bursar_pending_spend_org_ids',
  'bursar_renewal_org_ids',
  'bursar_stale_work_org_ids',
  'bursar_open_mismatch_org_ids',
  'bursar_settings_org_ids',
  'bursar_pending_draft_org_ids',
  'agent_proposal_decided_org_ids',
  'agent_webhook_delivery_org_id',
  'agent_webhook_dead_letter_org_ids',
  'bam_overdue_task_org_ids',
  'banter_scheduled_message_org_id',
  'banter_scheduled_pending_org_ids',
  'basis_engine_org_ids',
  'braid_engine_org_ids',
];

if (!usable) console.warn('[api/org-enumerators-live-orgs] SKIPPING: DATABASE_URL is not set. Point it at a migrated database.');

if (IN_CI && !usable) {
  describe('org enumerators return live orgs only (#466)', () => {
    it('has a DATABASE_URL in CI', () => {
      throw new Error('DATABASE_URL missing in CI');
    });
  });
}

(usable ? describe : describe.skip)('org enumerators return live orgs only (#466)', () => {
  const sql = postgres(DB_URL ?? 'postgres://x@localhost:1/x', { max: 2, onnotice: () => {} });
  const tag = Date.now().toString(36);

  afterAll(async () => {
    await sql.end();
  });

  async function newOrg(tx: postgres.Sql, label: string): Promise<string> {
    const [o] = await tx`INSERT INTO organizations (name, slug) VALUES (${`Enumerator ${label}`}, ${`enum-${label}-${tag}`}) RETURNING id`;
    return o!.id as string;
  }

  /** Runs `body` in a transaction that is always rolled back. */
  async function rolledBack(body: (tx: postgres.Sql) => Promise<void>): Promise<void> {
    await sql
      .begin(async (raw) => {
        await body(raw as unknown as postgres.Sql);
        throw new RollbackProbe();
      })
      .catch((err: unknown) => {
        if (!(err instanceof RollbackProbe)) throw err;
      });
  }

  async function seed(tx: postgres.Sql, org: string): Promise<void> {
    await tx`INSERT INTO bulwark_ingest_events (organization_id, source_idempotency_key, source, event_type, logged_at)
             VALUES (${org}, ${`enum-${tag}-${org}`}, 'bam', 'task.created', now())`;
    await tx`INSERT INTO bursar_org_settings (organization_id) VALUES (${org})`;
    await tx`INSERT INTO braid_org_settings (organization_id) VALUES (${org})`;
    await tx`INSERT INTO basis_org_settings (organization_id) VALUES (${org})`;
  }

  async function listed(tx: postgres.Sql): Promise<Record<string, string[]>> {
    const ids = async (q: Promise<postgres.RowList<postgres.Row[]>>) => (await q).map((r) => r.id as string);
    return {
      bulwark: await ids(tx`SELECT bulwark_engine_org_ids() AS id`),
      bursar: await ids(tx`SELECT bursar_settings_org_ids() AS id`),
      braid: await ids(tx`SELECT braid_engine_org_ids() AS id`),
      basis: await ids(tx`SELECT basis_engine_org_ids() AS id`),
    };
  }

  it('a live org is listed, an orphaned one is not (the radar-sweep incident)', async () => {
    await rolledBack(async (tx) => {
      const live = await newOrg(tx, 'live');
      const gone = await newOrg(tx, 'gone');
      await seed(tx, live);
      await seed(tx, gone);
      // Delete one org behind the FK, as the old Bastion test cleanup did.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM organizations WHERE id = ${gone}`;
      await tx`SET LOCAL session_replication_role = origin`;
      for (const [name, ids] of Object.entries(await listed(tx))) {
        expect(ids, name).toContain(live);
        expect(ids, name).not.toContain(gone);
      }
    });
  });

  it('a soft-deleted org is not listed', async () => {
    await rolledBack(async (tx) => {
      const org = await newOrg(tx, 'soft');
      await seed(tx, org);
      for (const ids of Object.values(await listed(tx))) expect(ids).toContain(org);
      await tx`UPDATE organizations SET deleted_at = now() WHERE id = ${org}`;
      for (const [name, ids] of Object.entries(await listed(tx))) expect(ids, name).not.toContain(org);
    });
  });

  it('every enumerator is a pinned SECURITY DEFINER that joins live organizations', async () => {
    const rows = await sql`
      SELECT p.proname, p.prosecdef, p.proconfig, p.prosrc
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = ANY (${ENUMERATORS})`;
    expect(rows.map((r) => r.proname).sort()).toEqual([...ENUMERATORS].sort());
    for (const r of rows) {
      expect(r.prosecdef, r.proname).toBe(true);
      expect(r.proconfig, r.proname).toContain('search_path=pg_catalog, public, pg_temp');
      expect(r.prosrc, r.proname).toMatch(/JOIN organizations o ON o\.id = [^\n]+ AND o\.deleted_at IS NULL/);
    }
  });
});
