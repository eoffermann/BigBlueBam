/**
 * #493: every Bin version keeps its own AV verdict (migration 0382), against a real migrated
 * database. The writers are the real statement shapes: bin-api's new-version UPDATE (advance
 * current_version_id with scan_status 'pending') and bin-av-scan's compare-and-set verdict UPDATE.
 * The check is the one consumers run: the version row joined to its asset, judged by
 * isBinVersionReadable from @bigbluebam/shared.
 *
 * Runs whenever DATABASE_URL points at a migrated database; skips otherwise.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { BURSAR_BIN_READ_POLICY, isBinVersionReadable, type BinVersionScanRow } from '@bigbluebam/shared';

const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('Bin per-version scan verdicts (#493, real DB)', () => {
  let sql: postgres.Sql;
  const org = randomUUID();
  const user = randomUUID();
  const asset = randomUUID();

  beforeAll(async () => {
    sql = postgres(DATABASE_URL as string, { max: 2, onnotice: () => {} });
    const slug = `bin-verdict-${org.slice(0, 8)}`;
    await sql`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Verdicts', ${slug})`;
    await sql`INSERT INTO users (id, org_id, email, display_name)
              VALUES (${user}, ${org}, ${`skipper-${user.slice(0, 8)}@gilligantravel.example`}, 'Skipper')`;
    await sql`INSERT INTO bin_assets (id, org_id, name, content_type, object_key, created_by)
              VALUES (${asset}, ${org}, 'Rescue plan.pdf', 'application/pdf', '', ${user})`;
  }, 60_000);

  afterAll(async () => {
    if (!sql) return;
    await sql`UPDATE bin_assets SET current_version_id = NULL WHERE id = ${asset}`;
    await sql`DELETE FROM bin_asset_versions WHERE asset_id = ${asset}`;
    await sql`DELETE FROM bin_assets WHERE id = ${asset}`;
    await sql`DELETE FROM users WHERE id = ${user}`;
    await sql`DELETE FROM organizations WHERE id = ${org}`;
    await sql.end({ timeout: 5 });
  });

  let n = 0;
  let firstVersion = '';
  /** bin-api's version insert + the UPDATE that makes it current with a pending scan. */
  async function uploadVersion(): Promise<string> {
    n += 1;
    const id = randomUUID();
    const key = `${org}/bin/${asset}/${id}/rescue-plan.pdf`;
    await sql`INSERT INTO bin_asset_versions (id, asset_id, version_number, object_key, size, content_type, uploaded_by)
              VALUES (${id}, ${asset}, ${n}, ${key}, 10, 'application/pdf', ${user})`;
    await sql`UPDATE bin_assets SET current_version_id = ${id}, object_key = ${key}, scan_status = 'pending', scan_attempts = 0
              WHERE id = ${asset}`;
    return id;
  }

  /** bin-av-scan's verdict: a compare-and-set on the version it scanned (#484). */
  async function scanVerdict(versionId: string, verdict: string): Promise<boolean> {
    const rows = await sql`UPDATE bin_assets SET scan_status = ${verdict}
                           WHERE id = ${asset} AND scan_status = 'pending' AND current_version_id IS NOT DISTINCT FROM ${versionId}
                           RETURNING id`;
    return rows.length === 1;
  }

  /** What a consumer reads for a version, judged by the shared check. */
  async function readable(versionId: string): Promise<{ ok: boolean; verdict: string | null }> {
    const [row] = await sql<BinVersionScanRow[]>`
      SELECT a.id AS asset_id, a.org_id AS asset_org_id,
             v.id AS version_id, v.asset_id AS version_asset_id, v.scan_status AS version_scan_status
        FROM bin_assets a LEFT JOIN bin_asset_versions v ON v.id = ${versionId}
       WHERE a.id = ${asset}`;
    return {
      ok: isBinVersionReadable(row, { orgId: org, assetId: asset, versionId }, BURSAR_BIN_READ_POLICY),
      verdict: row?.version_scan_status ?? null,
    };
  }

  it('a new version starts pending; the scanner verdict lands on the version it scanned', async () => {
    const v1 = await uploadVersion();
    firstVersion = v1;
    expect(await readable(v1)).toEqual({ ok: false, verdict: 'pending' });
    expect(await scanVerdict(v1, 'clean')).toBe(true);
    expect(await readable(v1)).toEqual({ ok: true, verdict: 'clean' });
  });

  it('the asset moves on: the pinned clean version stays clean while the new upload is pending, then infected', async () => {
    const v1 = firstVersion;
    const v2 = await uploadVersion();
    expect(await readable(v1)).toEqual({ ok: true, verdict: 'clean' });
    expect(await readable(v2)).toEqual({ ok: false, verdict: 'pending' });

    expect(await scanVerdict(v2, 'infected')).toBe(true);
    expect(await readable(v2)).toEqual({ ok: false, verdict: 'infected' });
    // v1's verdict is still its own.
    expect(await readable(v1)).toEqual({ ok: true, verdict: 'clean' });
  });

  it('a version replaced before its scan stays unscanned, even after the newer version is clean', async () => {
    const v3 = await uploadVersion();
    const v4 = await uploadVersion();
    // The scan of v3 finishes late: its compare-and-set no longer matches, so nothing is written.
    expect(await scanVerdict(v3, 'clean')).toBe(false);
    expect(await scanVerdict(v4, 'clean')).toBe(true);
    expect(await readable(v4)).toEqual({ ok: true, verdict: 'clean' });
    // The asset row says clean, but that verdict is v4's. v3 was never scanned.
    expect(await readable(v3)).toEqual({ ok: false, verdict: 'pending' });
  });
});
