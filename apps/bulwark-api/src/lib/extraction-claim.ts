import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { LLM_CALL_TIMEOUT_MAX_MS, type BulwarkExtractionNotStartedReason } from '@bigbluebam/shared';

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

// ── The waiting version (#451, migration 0372) ──
//
// A call for a new version of the document that finds an older version's run holding the claim is
// refused (409 EXTRACTION_BUSY). The contract records that version (its hash and when it was
// refused) so it is never dropped: the finishing run re-queues it, and the re-drive tick re-queues
// any that a lost enqueue left behind. A run that claims the contract for that version, or for a
// job created after it was recorded (whose bytes are at least as new), clears it.

/** Record the version a busy answer refused. A later refusal overwrites an earlier one. */
export async function recordPendingExtraction(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  docHash: string,
): Promise<void> {
  await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_pending_doc_hash = ${docHash}, extraction_pending_at = now()
     WHERE id = ${contractId} AND organization_id = ${orgId}
  `);
}

/**
 * Clear the waiting version once a claimed run covers it: the same document, or a job created at or
 * after the refusal (it read the asset after the waiting version was uploaded). Answers whether a
 * waiting version was cleared.
 */
export async function clearPendingExtraction(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  docHash: string,
  requestedAt: Date | null,
): Promise<boolean> {
  const requested = requestedAt ? requestedAt.toISOString() : null;
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_pending_doc_hash = NULL, extraction_pending_at = NULL
     WHERE id = ${contractId} AND organization_id = ${orgId}
       AND extraction_pending_doc_hash IS NOT NULL
       AND (extraction_pending_doc_hash = ${docHash}
            OR (${requested}::timestamptz IS NOT NULL AND extraction_pending_at <= ${requested}::timestamptz))
    RETURNING id
  `);
  return rows(res).length > 0;
}

export interface PendingExtraction {
  contract_id: string;
  doc_hash: string;
  pending_at: string;
}

/**
 * The contract's waiting version, when one is recorded and no run holds the claim (a held claim
 * will re-check when it ends). Null otherwise.
 */
export async function pendingExtraction(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
): Promise<PendingExtraction | null> {
  const res = await exec.execute(sql`
    SELECT id, extraction_pending_doc_hash, extraction_pending_at FROM bulwark_contracts
     WHERE id = ${contractId} AND organization_id = ${orgId}
       AND extraction_pending_doc_hash IS NOT NULL AND extraction_claim_token IS NULL
  `);
  const row = rows<{ id: string; extraction_pending_doc_hash: string; extraction_pending_at: string | Date }>(res)[0];
  return row
    ? { contract_id: row.id, doc_hash: row.extraction_pending_doc_hash, pending_at: new Date(row.extraction_pending_at).toISOString() }
    : null;
}

/** Orgs with a waiting version and no claim held (#451 re-drive). Through the migration 0372 definer function. */
export async function orgsWithPendingExtractions(exec: ClaimExecutor): Promise<string[]> {
  const res = await exec.execute(sql`SELECT bulwark_pending_extraction_org_ids() AS organization_id`);
  return rows<{ organization_id: string }>(res).map((r) => r.organization_id);
}

/** One org's contracts with a waiting version and no claim held. Run inside the org's scope. */
export async function listPendingExtractions(exec: ClaimExecutor, orgId: string, limit = 100): Promise<PendingExtraction[]> {
  const res = await exec.execute(sql`
    SELECT id, extraction_pending_doc_hash, extraction_pending_at FROM bulwark_contracts
     WHERE organization_id = ${orgId}
       AND extraction_pending_doc_hash IS NOT NULL AND extraction_claim_token IS NULL
     ORDER BY extraction_pending_at
     LIMIT ${limit}
  `);
  return rows<{ id: string; extraction_pending_doc_hash: string; extraction_pending_at: string | Date }>(res).map((r) => ({
    contract_id: r.id,
    doc_hash: r.extraction_pending_doc_hash,
    pending_at: new Date(r.extraction_pending_at).toISOString(),
  }));
}

// ── Stranded never-extracted contracts (#464, migration 0376) ──
//
// A contract is registered `pending` with one enqueue. If that job is lost (it ran out of attempts
// while bulwark-api stayed at its extraction cap, or the enqueue itself failed), no claim is taken
// and no waiting version is recorded, so neither re-drive list sees it and it stays `pending`
// forever. The re-drive now also lists never-extracted contracts with no claim and no waiting
// version that have not changed for STRANDED_EXTRACTION_AFTER_MS; the worker's tick re-queues each
// one only when the queue holds no live job for it. A contract whose job could not start leaves
// `pending` (#465: it is set failed with the reason), so it is not listed again.

/** How long a never-extracted contract sits untouched before the re-drive checks it for a live job. */
export const STRANDED_EXTRACTION_AFTER_MS = 15 * 60_000;

export interface StrandedExtraction {
  contract_id: string;
  since: string;
}

/** Orgs with a stranded never-extracted contract. Through the migration 0376 definer function. */
export async function orgsWithStrandedExtractions(exec: ClaimExecutor, afterMs = STRANDED_EXTRACTION_AFTER_MS): Promise<string[]> {
  const res = await exec.execute(sql`SELECT bulwark_stranded_extraction_org_ids(${seconds(afterMs)}) AS organization_id`);
  return rows<{ organization_id: string }>(res).map((r) => r.organization_id);
}

/** One org's stranded never-extracted contracts, oldest first. Run inside the org's scope. */
export async function listStrandedExtractions(
  exec: ClaimExecutor,
  orgId: string,
  afterMs = STRANDED_EXTRACTION_AFTER_MS,
  limit = 100,
): Promise<StrandedExtraction[]> {
  const res = await exec.execute(sql`
    SELECT id, updated_at FROM bulwark_contracts
     WHERE organization_id = ${orgId}
       AND extraction_status = 'pending'
       AND extraction_claim_token IS NULL
       AND extraction_pending_doc_hash IS NULL
       AND updated_at < now() - (${seconds(afterMs)} || ' seconds')::interval
     ORDER BY updated_at
     LIMIT ${limit}
  `);
  return rows<{ id: string; updated_at: string | Date }>(res).map((r) => ({
    contract_id: r.id,
    since: new Date(r.updated_at).toISOString(),
  }));
}

// ── A job that ended before it could start (#465) ──
//
// The worker can end a job before it ever reaches run-extraction: the Bin asset has no stored
// file, the file is gone from storage, the file is over the worker's document size cap (#507), its
// text is over the 32 MiB body cap, or the start answers a
// 4xx no retry can change. Nothing claimed the contract, so nothing cleared a waiting version the
// job was meant to cover, and the five-minute re-drive queued it again, re-downloading the document
// each time, forever. The job now reports why it stopped; this records the reason on the contract
// (shown on the contract page, like the #452 parked reason), sets a never-extracted contract failed,
// and clears the waiting version it covered (recorded at or before the job was created), so the
// re-drive has nothing left to queue. A person's re-extract clears the reason.

// The shared request contract's reason list, so a reason the worker can send always has words here.
export type ExtractionNotStartedReason = BulwarkExtractionNotStartedReason;

const NOT_STARTED_WHY: Record<ExtractionNotStartedReason, string> = {
  // #493: the worker reads a document only once its current Bin version passed the virus scan.
  not_clean:
    'the document file did not pass the virus scan in Bin (it was flagged, or the scan failed). Upload a clean copy of the document in Bin',
  no_file: 'the document has no stored file in Bin. Upload the document again in Bin',
  // #469: reported only when storage positively answered that the file does not exist; an outage is
  // retried by the worker and never reported, so this wording can name the real cause.
  unreadable: 'the document file is no longer in storage; it may have been deleted from Bin. Upload the document again in Bin',
  too_large: 'the document text is over the 32 MiB extraction limit. Split it into smaller documents',
  // #507: the file itself is over the size the extraction reads (WORKER_DOCUMENT_MAX_BYTES, 50 MiB
  // unless an administrator changed it), so it was never read.
  file_too_large:
    'the document file is too large to read for extraction (the limit is 50 MiB unless your administrator changed it). Upload a smaller copy of the document in Bin, or split it into several documents',
  rejected: 'the extraction service refused the request. If this keeps happening, contact your administrator',
};

/** The plain-words reason shown on the contract: never extracted (`first`) or a newer version not extracted. */
export function extractionNotStartedText(reason: ExtractionNotStartedReason, first: boolean): string {
  const why = NOT_STARTED_WHY[reason];
  return first
    ? `Extraction could not start: ${why}, then click Extract.`
    : `The newest version of the document was not extracted: ${why}, then click Extract. The obligations shown come from the earlier version.`;
}

export interface ExtractionNotStartedOutcome {
  recorded: boolean;
  marked_failed: boolean;
  cleared_pending_version: boolean;
}

/**
 * Record why a job ended before starting. One statement, and only while no run holds the claim (a
 * live run settles the contract itself and re-queues any waiting version when it ends).
 */
export async function recordExtractionNotStarted(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  reason: ExtractionNotStartedReason,
  requestedAt: Date,
): Promise<ExtractionNotStartedOutcome> {
  const requested = requestedAt.toISOString();
  // `was` is the row as it stood, so the answer says what this statement changed.
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts AS c
       SET extraction_error = CASE WHEN was.extraction_status = 'pending'
                                   THEN ${extractionNotStartedText(reason, true)}
                                   ELSE ${extractionNotStartedText(reason, false)} END,
           extraction_status = CASE WHEN was.extraction_status = 'pending' THEN 'failed' ELSE was.extraction_status END,
           extraction_pending_doc_hash = CASE WHEN was.extraction_pending_at <= ${requested}::timestamptz
                                              THEN NULL ELSE was.extraction_pending_doc_hash END,
           extraction_pending_at = CASE WHEN was.extraction_pending_at <= ${requested}::timestamptz
                                        THEN NULL ELSE was.extraction_pending_at END,
           updated_at = now()
      FROM (SELECT id, extraction_status, extraction_pending_doc_hash, extraction_pending_at FROM bulwark_contracts
             WHERE id = ${contractId} AND organization_id = ${orgId}) AS was
     WHERE c.id = was.id AND c.extraction_claim_token IS NULL
    RETURNING was.extraction_status AS was_status, was.extraction_pending_at AS was_pending_at, c.extraction_pending_at
  `);
  const row = rows<{ was_status: string; was_pending_at: string | Date | null; extraction_pending_at: string | Date | null }>(res)[0];
  if (!row) return { recorded: false, marked_failed: false, cleared_pending_version: false };
  return {
    recorded: true,
    marked_failed: row.was_status === 'pending',
    cleared_pending_version: row.was_pending_at !== null && row.extraction_pending_at === null,
  };
}

// ── Abandoned runs (#452, migration 0373) ──
//
// A run whose process died leaves its claim to go stale; the re-drive tick re-queues the contract
// and the successor closes the dead run. Before this there was no per-contract limit, so a document
// that always killed bulwark-api (out of memory, a native crash) was re-driven forever and took the
// other extractions on its replica down each cycle. The successor now counts each dead run it
// closes; at BULWARK_EXTRACTION_MAX_ABANDONS in a row it parks the contract (the Bastion autofill
// failure-streak pattern): extraction_status 'failed', a plain-words extraction_error, no run
// started, the claim released, so the re-drive never sees it again. A run that reaches its end
// resets the count, and a person's re-extract resets it too, so a deliberate retry always runs.

/** Consecutive abandoned runs before a contract is parked. */
export const BULWARK_EXTRACTION_MAX_ABANDONS = 3;

/** What a parked contract shows (contract detail page, MCP, REST). */
export const EXTRACTION_PARKED_REASON = `Extraction stopped partway through ${BULWARK_EXTRACTION_MAX_ABANDONS} times in a row, so it was paused. The document may be too large or damaged. Click Extract on the contract to try again.`;

// #463: which deaths count. A graceful stop (a deploy, a restart, a scale-in) marks its runs
// 'interrupted' within the stop grace and they are never closed here, so they never count. What is
// left is a run whose process died. When a process dies with several runs in flight, nothing says
// which document killed it, and counting it against all of them parked innocent co-tenants. So the
// rule is: a death counts only when the run was running alone. The first death of a contract that
// was not confined (extraction_run_alone false) counts nothing and sets extraction_run_alone; from
// then on its runs start only with the process to themselves (the run-extraction route takes the
// exclusive slot), so each further death is that document's own and counts. A run that reaches its
// end clears the flag and the count. A poisonous document is therefore parked after
// BULWARK_EXTRACTION_MAX_ABANDONS deaths while alone (one more death than before, the one that
// confined it), and a co-tenant of one costs a single solo run, never a park.

export interface DeadRunsOutcome {
  /** The streak after this call. */
  count: number;
  /** Whether these deaths counted (the dead run was confined to its process, so it ran alone). */
  attributed: boolean;
}

/**
 * Record `n` closed dead runs. Counted only when the contract was already confined to running alone;
 * otherwise the contract is confined from now on and nothing is counted. Null: no such contract.
 */
export async function recordDeadRuns(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  n: number,
): Promise<DeadRunsOutcome | null> {
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts AS c
       SET extraction_abandon_count = c.extraction_abandon_count + CASE WHEN was.extraction_run_alone THEN ${n} ELSE 0 END,
           extraction_run_alone = true
      FROM (SELECT id, extraction_run_alone FROM bulwark_contracts
             WHERE id = ${contractId} AND organization_id = ${orgId}) AS was
     WHERE c.id = was.id
    RETURNING c.extraction_abandon_count, was.extraction_run_alone AS attributed
  `);
  const row = rows<{ extraction_abandon_count: number | string; attributed: boolean }>(res)[0];
  return row ? { count: Number(row.extraction_abandon_count), attributed: row.attributed === true } : null;
}

/** Whether the contract's runs must start alone in their process (#463). False when there is no such contract. */
export async function extractionRunsAlone(exec: ClaimExecutor, orgId: string, contractId: string): Promise<boolean> {
  const res = await exec.execute(sql`
    SELECT extraction_run_alone FROM bulwark_contracts WHERE id = ${contractId} AND organization_id = ${orgId}
  `);
  return rows<{ extraction_run_alone: boolean }>(res)[0]?.extraction_run_alone === true;
}

/**
 * A graceful stop gives the claim up (#463): backdated past the lease, so the next re-drive tick (and
 * any start) can take it at once, instead of waiting out the lease. Only while `token` holds it.
 */
export async function expireExtractionClaim(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  token: string,
  leaseMs = EXTRACTION_CLAIM_LEASE_MS,
): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_claimed_at = now() - (${seconds(leaseMs) + 1} || ' seconds')::interval
     WHERE id = ${contractId} AND organization_id = ${orgId} AND extraction_claim_token = ${token}
    RETURNING id
  `);
  return rows(res).length > 0;
}

/**
 * Park the contract: failed, with the reason. Only while `token` holds the claim, so it never
 * overwrites a successor's status. The caller releases the claim.
 */
export async function parkExtraction(
  exec: ClaimExecutor,
  orgId: string,
  contractId: string,
  token: string,
  reason = EXTRACTION_PARKED_REASON,
): Promise<boolean> {
  const res = await exec.execute(sql`
    UPDATE bulwark_contracts
       SET extraction_status = 'failed', extraction_error = ${reason}, updated_at = now()
     WHERE id = ${contractId} AND organization_id = ${orgId} AND extraction_claim_token = ${token}
    RETURNING id
  `);
  return rows(res).length > 0;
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
