import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';

// The radar sweep's per-org lease (#425).
//
// The sweep used to guard itself with a SESSION advisory lock (pg_try_advisory_lock then
// pg_advisory_unlock as two separate db.execute calls on the postgres.js pool). A session lock
// belongs to the connection that took it, and the pool routes the unlock to whichever connection
// is free, so the unlock usually missed, the lock stayed on a pooled connection that kept serving
// traffic, and every later sweep for that org returned "nothing to do" without a log line.
//
// Burn's rule applies here (apps/burn-api/src/lib/advisory-lock.ts): no lock-holding transaction
// may contain an outbound HTTP call, and the radar body makes LLM calls (draftNotice). So the
// guard is a row CLAIM with a lease, the pattern Burn uses for its LLM families
// (burn_ingest_events claimed_by / claimed_at, heartbeated, reclaimed when cold):
//   - acquire is ONE statement that sets a random token and an expiry on the org's
//     bulwark_org_settings row only when no live lease is there, and answers the token or null;
//   - renew pushes the expiry out only while the row still carries this sweep's token;
//   - release clears the lease only while the row still carries this sweep's token.
// Every step is a single statement, so which pooled connection runs it does not matter, and a
// sweep that dies without releasing frees the org when the lease expires.
//
// Dependency-light on purpose (drizzle's sql plus a minimal executor), so the unit tests load it
// without env or a database.

export interface LeaseExecutor {
  execute(query: SQL): Promise<unknown>;
}

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

/** Lease length. Renewed by the holder at a third of this, so only a dead sweep lets it lapse. */
export const RADAR_LEASE_MS = 10 * 60 * 1000;

function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Claim the radar lease for one org. Answers the lease token, or null when another sweep holds a
 * live lease. Creates the settings row when the org has none (every column has a default).
 */
export async function acquireRadarLease(
  exec: LeaseExecutor,
  orgId: string,
  ttlMs = RADAR_LEASE_MS,
): Promise<string | null> {
  const token = randomUUID();
  const res = await exec.execute(sql`
    INSERT INTO bulwark_org_settings (organization_id, radar_lease_token, radar_lease_expires_at)
    VALUES (${orgId}, ${token}, now() + (${seconds(ttlMs)} || ' seconds')::interval)
    ON CONFLICT (organization_id) DO UPDATE
       SET radar_lease_token = EXCLUDED.radar_lease_token,
           radar_lease_expires_at = EXCLUDED.radar_lease_expires_at
     WHERE bulwark_org_settings.radar_lease_token IS NULL
        OR bulwark_org_settings.radar_lease_expires_at IS NULL
        OR bulwark_org_settings.radar_lease_expires_at < now()
    RETURNING radar_lease_token
  `);
  const row = rows<{ radar_lease_token: string }>(res)[0];
  return row?.radar_lease_token === token ? token : null;
}

/** Extend a held lease. Answers false when this sweep no longer holds it (it lapsed and was taken). */
export async function renewRadarLease(
  exec: LeaseExecutor,
  orgId: string,
  token: string,
  ttlMs = RADAR_LEASE_MS,
): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_org_settings
       SET radar_lease_expires_at = now() + (${seconds(ttlMs)} || ' seconds')::interval
     WHERE organization_id = ${orgId} AND radar_lease_token = ${token}
    RETURNING organization_id
  `);
  return rows(res).length > 0;
}

/** Release a held lease. A no-op when the token no longer matches, so it never frees a successor. */
export async function releaseRadarLease(exec: LeaseExecutor, orgId: string, token: string): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_org_settings
       SET radar_lease_token = NULL, radar_lease_expires_at = NULL
     WHERE organization_id = ${orgId} AND radar_lease_token = ${token}
    RETURNING organization_id
  `);
  return rows(res).length > 0;
}

/** When the current holder's lease runs out, for the "skipped" log line. Null when none is held. */
export async function radarLeaseExpiry(exec: LeaseExecutor, orgId: string): Promise<string | null> {
  const res = await exec.execute(sql`
    SELECT radar_lease_expires_at FROM bulwark_org_settings WHERE organization_id = ${orgId}
  `);
  const v = rows<{ radar_lease_expires_at: string | Date | null }>(res)[0]?.radar_lease_expires_at;
  return v ? new Date(v).toISOString() : null;
}
