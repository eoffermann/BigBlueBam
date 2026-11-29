import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { LLM_CALL_TIMEOUT_MAX_MS } from '@bigbluebam/shared';

// The per-contract extraction claim (#426).
//
// The worker calls POST /v1/internal/run-extraction and BullMQ retries a failed call. Before this
// claim, a call that timed out on the worker side kept running in bulwark-api, and every retry
// started ANOTHER full extraction of the same contract from chunk 0 (up to five in parallel: five
// times the LLM spend, and the contract's extraction_status flipping as each finished). Now the
// first call claims the contract row with a random token; a retry or duplicate that finds a live
// claim answers "in_progress" and starts nothing.
//
// This is Burn's row-claim pattern for its LLM families (no lock-holding transaction may contain an
// outbound HTTP call, see apps/burn-api/src/lib/advisory-lock.ts): every step is ONE statement, so
// pool routing cannot split it, the holder heartbeats claimed_at after each chunk, and a claim whose
// holder died is reclaimable once it is older than the lease.
//
// Dependency-light (drizzle's sql plus a minimal executor) so the unit tests load it directly.

export interface ClaimExecutor {
  execute(query: SQL): Promise<unknown>;
}

function rows<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}

/**
 * How stale a claim must be before another call may take it over. The holder heartbeats after
 * every chunk, and the longest gap between heartbeats is one LLM call (at most
 * LLM_CALL_TIMEOUT_MAX_MS) plus that chunk's writes, so twice the LLM ceiling leaves a live
 * extraction alone while freeing a dead one within minutes.
 */
export const EXTRACTION_CLAIM_LEASE_MS = 2 * LLM_CALL_TIMEOUT_MAX_MS;

function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Claim a contract for extraction. Answers the claim token, or null when the claim is held or the
 * contract does not exist. `docHash` is the hash of the document this run extracts (#436); it is
 * stored on the claim so a call for a different version can be told apart from a duplicate.
 */
export async function claimExtraction(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  leaseMs = EXTRACTION_CLAIM_LEASE_MS,
  docHash: string | null = null,
): Promise<string | null> {
  const token = randomUUID();
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_claim_token = ${token}, extraction_claim_doc_hash = ${docHash}, extraction_claimed_at = now()
     WHERE id = ${contractId} AND organization_id = ${orgId}
       AND (extraction_claim_token IS NULL
            OR extraction_claimed_at IS NULL
            OR extraction_claimed_at < now() - (${seconds(leaseMs)} || ' seconds')::interval)
    RETURNING extraction_claim_token
  `);
  const row = rows<{ extraction_claim_token: string }>(res)[0];
  return row?.extraction_claim_token === token ? token : null;
}

/** Refresh the claim after a chunk. Answers false when this run no longer holds it. */
export async function heartbeatExtractionClaim(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  token: string,
): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts SET extraction_claimed_at = now()
     WHERE id = ${contractId} AND organization_id = ${orgId} AND extraction_claim_token = ${token}
    RETURNING id
  `);
  return rows(res).length > 0;
}

/** Release the claim. A no-op when the token no longer matches, so it never frees a successor. */
export async function releaseExtractionClaim(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  token: string,
): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_claim_token = NULL, extraction_claimed_at = NULL, extraction_claim_doc_hash = NULL
     WHERE id = ${contractId} AND organization_id = ${orgId} AND extraction_claim_token = ${token}
    RETURNING id
  `);
  return rows(res).length > 0;
}

/**
 * Orgs holding an extraction claim older than the lease (#432 re-drive). A cross-org read, so it
 * goes through the migration 0367 definer function, which returns org ids only.
 */
export async function orgsWithStaleExtractionClaims(
  exec: ClaimExecutor,
  leaseMs = EXTRACTION_CLAIM_LEASE_MS,
): Promise<string[]> {
  const res = await exec.execute(sql`SELECT bulwark_stale_extraction_org_ids(${seconds(leaseMs)}) AS organization_id`);
  return rows<{ organization_id: string }>(res).map((r) => r.organization_id);
}

export interface StaleExtractionClaim {
  contract_id: string;
  claimed_at: string;
}

/**
 * One org's contracts whose extraction claim went stale: the holder stopped heartbeating (bulwark-api
 * died or was redeployed mid-run), so nothing will finish the extraction or re-queue it. Run inside
 * the org's scope. Oldest first, bounded so one tick never enqueues an unbounded batch.
 */
export async function listStaleExtractionClaims(
  exec: ClaimExecutor,
  orgId: string,
  leaseMs = EXTRACTION_CLAIM_LEASE_MS,
  limit = 100,
): Promise<StaleExtractionClaim[]> {
  const res = await exec.execute(sql`
    SELECT id, extraction_claimed_at FROM bulwark_contracts
     WHERE organization_id = ${orgId}
       AND extraction_claim_token IS NOT NULL
       AND extraction_claimed_at < now() - (${seconds(leaseMs)} || ' seconds')::interval
     ORDER BY extraction_claimed_at
     LIMIT ${limit}
  `);
  return rows<{ id: string; extraction_claimed_at: string | Date }>(res).map((r) => ({
    contract_id: r.id,
    claimed_at: new Date(r.extraction_claimed_at).toISOString(),
  }));
}

/** The contract's claim state, for the in-progress answer. Null when the contract does not exist. */
export async function extractionClaimState(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
): Promise<{ held: boolean; claimedAt: string | null; docHash: string | null } | null> {
  const res = await exec.execute(sql`
    SELECT extraction_claim_token, extraction_claimed_at, extraction_claim_doc_hash FROM bulwark_contracts
     WHERE id = ${contractId} AND organization_id = ${orgId}
  `);
  const row = rows<{
    extraction_claim_token: string | null;
    extraction_claimed_at: string | Date | null;
    extraction_claim_doc_hash: string | null;
  }>(res)[0];
  if (!row) return null;
  return {
    held: row.extraction_claim_token !== null,
    claimedAt: row.extraction_claimed_at ? new Date(row.extraction_claimed_at).toISOString() : null,
    docHash: row.extraction_claim_doc_hash ?? null,
  };
}
