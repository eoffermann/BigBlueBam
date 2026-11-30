import { z } from 'zod';
import { BulwarkExtractionRunStatus } from './bulwark.js';

// The worker-to-bulwark-api internal contract (#456). Before this, both sides typed it by hand: the
// routes cast request bodies and checked fields for presence only (a malformed org_id reached
// set_config and came back as a 500), and the worker re-declared the run-status shape and matched
// the run-extraction result by string literals. Each route now safeParses its body with these
// schemas (400 VALIDATION_ERROR on a mismatch), and the worker parses every answer with the same
// schemas, so a change on one side that the other does not follow fails loudly instead of quietly.

const uuid = z.string().uuid();
/** A SHA-256 hex digest, as the worker computes it over the Bin bytes. */
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase SHA-256 hex digest');
const count = z.number().int().min(0);

// ── POST /v1/internal/run-extraction ──

export const bulwarkRunExtractionRequestSchema = z.object({
  org_id: uuid,
  contract_id: uuid,
  source_text: z.string(),
  source_doc_hash: sha256Hex,
  provider_id: uuid.nullable().optional(),
  /** The worker's BullMQ job creation time (#437). */
  requested_at: z.string().datetime({ offset: true }).nullable().optional(),
});
export type BulwarkRunExtractionRequest = z.infer<typeof bulwarkRunExtractionRequestSchema>;

const runResultBase = {
  obligations_extracted: count,
  low_confidence_count: count,
};

/**
 * The 2xx `data` of run-extraction, one shape per status:
 * - started (202): this call claimed the contract and the run continues in bulwark-api; poll it.
 * - in_progress (200): a run of the same document holds the claim; run_id is that run once its row
 *   exists (null while it is being written).
 * - skipped (200): unchanged since a successful run.
 * - already_ran (200): a run of this document ended after this request was made (#437).
 * - parked (200): runs kept stopping without finishing, so the contract was paused (#452).
 */
export const bulwarkRunExtractionResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('started'), run_id: uuid, ...runResultBase }),
  z.object({ status: z.literal('in_progress'), run_id: uuid.nullable(), ...runResultBase }),
  z.object({ status: z.literal('skipped'), run_id: uuid.nullable(), ...runResultBase }),
  z.object({ status: z.literal('already_ran'), run_id: uuid.nullable(), ...runResultBase }),
  z.object({ status: z.literal('parked'), run_id: z.string().nullable(), ...runResultBase }),
]);
export type BulwarkRunExtractionResult = z.infer<typeof bulwarkRunExtractionResultSchema>;

/** details[0] of a 409 EXTRACTION_BUSY: the run the caller waits on and its remaining work (#451). */
export const bulwarkExtractionBusyDetailSchema = z.object({
  run_id: uuid.nullable(),
  chunk_count: count.nullable(),
  last_processed_chunk: z.number().int().min(-1),
  remaining_chunks: count.nullable(),
});
export type BulwarkExtractionBusyDetail = z.infer<typeof bulwarkExtractionBusyDetailSchema>;

/** details[0] of a 429 EXTRACTION_CAPACITY: the per-process cap and when to retry (#450). */
export const bulwarkExtractionCapacityDetailSchema = z.object({
  active: count,
  limit: z.number().int().positive(),
  retry_after_ms: z.number().int().positive(),
});
export type BulwarkExtractionCapacityDetail = z.infer<typeof bulwarkExtractionCapacityDetailSchema>;

// ── POST /v1/internal/extraction-not-started ──

/**
 * Why a worker job ended before it could start an extraction (#465), so bulwark-api can record the
 * reason on the contract and clear the waiting-version marker the job was meant to cover:
 * - no_file: the contract's Bin asset has no stored object key;
 * - unreadable: storage answered on every attempt that the object does not exist (deleted or
 *   purged). Never sent for a storage outage, which the worker retries without reporting (#469);
 * - too_large: the extracted text is over BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES;
 * - rejected: run-extraction refused the start with a 4xx that no retry can change;
 * - not_clean: the document's current Bin version did not pass the virus scan (infected, or the
 *   scan failed), so its bytes are never read (#493). A scan still to come is retried, not reported.
 * - file_too_large: the document FILE is over the worker's WORKER_DOCUMENT_MAX_BYTES, so it is
 *   never read (#507). Permanent for that version; uploading a smaller one is the way forward.
 */
export const BulwarkExtractionNotStartedReason = z.enum([
  'no_file',
  'unreadable',
  'too_large',
  'rejected',
  'not_clean',
  'file_too_large',
]);
export type BulwarkExtractionNotStartedReason = z.infer<typeof BulwarkExtractionNotStartedReason>;

export const bulwarkExtractionNotStartedRequestSchema = z.object({
  org_id: uuid,
  contract_id: uuid,
  reason: BulwarkExtractionNotStartedReason,
  /** The worker's BullMQ job creation time: a waiting version recorded at or before it is the one this job covered. */
  requested_at: z.string().datetime({ offset: true }),
});
export type BulwarkExtractionNotStartedRequest = z.infer<typeof bulwarkExtractionNotStartedRequestSchema>;

/** What extraction-not-started did: whether the contract was found, set failed, and its waiting version cleared. */
export const bulwarkExtractionNotStartedResultSchema = z.object({
  recorded: z.boolean(),
  marked_failed: z.boolean(),
  cleared_pending_version: z.boolean(),
});
export type BulwarkExtractionNotStartedResult = z.infer<typeof bulwarkExtractionNotStartedResultSchema>;

// ── POST /v1/internal/extraction-status ──

export const bulwarkExtractionStatusRequestSchema = z.object({
  org_id: uuid,
  contract_id: uuid,
  run_id: uuid,
});
export type BulwarkExtractionStatusRequest = z.infer<typeof bulwarkExtractionStatusRequestSchema>;

/** A run's progress and outcome, as the worker's poll sees it. */
export const bulwarkExtractionRunProgressSchema = z.object({
  run_id: uuid,
  status: BulwarkExtractionRunStatus,
  chunk_count: count.nullable(),
  last_processed_chunk: z.number().int().min(-1),
  obligations_extracted: count,
  low_confidence_count: count,
  error: z.string().nullable(),
  /** False when the row says running but its claim is gone or stale (bulwark-api stopped mid-run). */
  live: z.boolean(),
});
export type BulwarkExtractionRunProgress = z.infer<typeof bulwarkExtractionRunProgressSchema>;

// ── POST /v1/internal/drain-event ──

export const bulwarkDrainEventRequestSchema = z.object({
  org_id: uuid,
  ingest_event_id: uuid,
});
export type BulwarkDrainEventRequest = z.infer<typeof bulwarkDrainEventRequestSchema>;

// ── The scheduled sweeps (radar-sweep, state-reconcile, gate-reconcile, retention,
//    extraction-redrive): an optional single org. ──

export const bulwarkSweepRequestSchema = z.object({
  organization_id: uuid.optional(),
});
export type BulwarkSweepRequest = z.infer<typeof bulwarkSweepRequestSchema>;

// ── POST /v1/internal/extraction-redrive ──

/**
 * One contract the re-drive tick re-enqueues: its org, its id, and when its stale claim was taken
 * (reason 'stale_claim') or when a newer document version was refused while another version's run
 * held the claim and nothing has extracted it since (reason 'pending_version', #451; claimed_at is
 * then the refusal time), or when a never-extracted contract last changed while it sits in
 * `pending` with no claim and no waiting version (reason 'stranded_pending', #464; the tick
 * re-queues it only when the queue holds no live job for it). An absent reason is a stale claim.
 */
export const bulwarkStaleExtractionSchema = z.object({
  org_id: uuid,
  contract_id: uuid,
  claimed_at: z.string().datetime({ offset: true }),
  reason: z.enum(['stale_claim', 'pending_version', 'stranded_pending']).optional(),
});

export const bulwarkExtractionRedriveResultSchema = z.object({
  contracts: z.array(bulwarkStaleExtractionSchema),
});
export type BulwarkExtractionRedriveResult = z.infer<typeof bulwarkExtractionRedriveResultSchema>;
