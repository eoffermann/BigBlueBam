import type { FastifyInstance } from 'fastify';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES,
  type BulwarkExtractionBusyDetail,
  type BulwarkExtractionCapacityDetail,
  type BulwarkExtractionNotStartedResult,
  type BulwarkExtractionRedriveResult,
  type BulwarkRunExtractionResult,
  type BulwarkStaleExtraction,
  bulwarkDrainEventRequestSchema,
  bulwarkExtractionNotStartedRequestSchema,
  bulwarkExtractionStatusRequestSchema,
  bulwarkIngestEventSchema,
  bulwarkRunExtractionRequestSchema,
  bulwarkSweepRequestSchema,
} from '@bigbluebam/shared';
import { createInternalSecretGuard } from '@bigbluebam/service-health';
import { env } from '../env.js';
import { writeIngestEvent } from '../services/ingest.service.js';
import { type ProposalDecidedEnvelope, handleProposalDecided } from '../subscriptions/proposal-decided.js';
import { drainIngestEvent } from '../services/firing.service.js';
import { beginExtraction, extractionRunStatus } from '../services/extraction.service.js';
import {
  orgsWithBulwarkData,
  radarSweep,
  stateReconcile,
  retentionSweep,
} from '../services/sweeps.service.js';
import { rebuildGate, rebuildAllGates } from '../services/gate.service.js';
import { db } from '../db/index.js';
import { withOrgScope } from '../db/org-scope.js';
import {
  listPendingExtractions,
  listStaleExtractionClaims,
  listStrandedExtractions,
  orgsWithPendingExtractions,
  orgsWithStaleExtractionClaims,
  orgsWithStrandedExtractions,
  extractionRunsAlone,
  recordExtractionNotStarted,
} from '../lib/extraction-claim.js';
import { DB_POOL_MAX } from '../db/pool-size.js';
import {
  type ExtractionSlots,
  createExtractionSlots,
  extractionSlotLimit,
  redisAloneReservationStore,
} from '../lib/extraction-slots.js';

/** How long the worker is told to wait before retrying a start refused at the extraction cap (#450). */
const EXTRACTION_CAPACITY_RETRY_AFTER_MS = 30_000;

const uuidSchema = z.string().uuid();

/**
 * The standard 400 envelope for an internal body that does not match its shared contract (#456),
 * naming each field that failed.
 */
function sendValidationError(reply: FastifyReply, requestId: string, message: string, error: z.ZodError) {
  return reply.status(400).send({
    error: {
      code: 'VALIDATION_ERROR',
      message,
      details: error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
      request_id: requestId,
    },
  });
}

// The suite-wide internal-route guard (#252, @bigbluebam/service-health): constant-time compare,
// fails CLOSED with no secret configured, direct private-network peers only.
const requireInternalSecret = createInternalSecretGuard({ secrets: () => [env.INTERNAL_SERVICE_SECRET] });

// Run a per-org engine over one org (when body.organization_id is set) or every org with
// Bulwark data, aggregating a summary. Each (org) is wrapped log-and-continue so one bad org
// never aborts the sweep (spec §4.5).
//
// These routes carry no session, so nothing binds app.current_org_id for them. Every org's work
// runs inside withOrgScope (#432); without it, under BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role,
// every engine read zero rows and reported success.
async function sweepAllOrgs<T>(
  fastify: FastifyInstance,
  label: string,
  scopeOrg: string | undefined,
  run: (orgId: string) => Promise<T>,
): Promise<{ orgs: number; results: Array<{ org_id: string; result: T | null }> }> {
  const started = Date.now();
  const orgIds = scopeOrg ? [scopeOrg] : await orgsWithBulwarkData();
  fastify.log.info({ label, orgs: orgIds.length }, `bulwark ${label}: starting over ${orgIds.length} org(s)`);
  const results: Array<{ org_id: string; result: T | null }> = [];
  for (const [i, orgId] of orgIds.entries()) {
    // #428: one line per org as it goes, so a stall inside one org is visible (orgs run serially).
    const orgStarted = Date.now();
    fastify.log.info({ label, orgId, org: i + 1, of: orgIds.length }, `bulwark ${label}: org ${i + 1}/${orgIds.length}`);
    try {
      results.push({ org_id: orgId, result: await withOrgScope(orgId, () => run(orgId)) });
      fastify.log.info(
        { label, orgId, org: i + 1, of: orgIds.length, orgMs: Date.now() - orgStarted },
        `bulwark ${label}: org ${i + 1}/${orgIds.length} done`,
      );
    } catch (err) {
      fastify.log.error({ err, orgId, label }, `bulwark ${label}: org failed`);
      results.push({ org_id: orgId, result: null });
    }
  }
  fastify.log.info(
    { label, orgs: orgIds.length, failed: results.filter((r) => r.result === null).length, elapsedMs: Date.now() - started },
    `bulwark ${label}: complete`,
  );
  return { orgs: orgIds.length, results };
}

// Internal service-to-service routes (spec 5.1 / 6). Registered under { prefix: '/v1' } so the
// live paths are /v1/internal/events and /v1/internal/proposal-decided. The bolt-api dispatch
// hook (M6) POSTs to /v1/internal/events with the /v1 prefix present (Braid shipped a live 404
// by targeting /internal/events without it - do NOT drop the /v1).
// #450: the per-process cap on background extractions, sized from the DB pool. One per process, so
// the SIGTERM handler (server.ts) reaches the same runs the route started (#463).
// #471: the alone reservation is shared by every replica through Redis.
let processSlots: ExtractionSlots | null = null;
function extractionSlotsForProcess(fastify: FastifyInstance): ExtractionSlots {
  if (!processSlots) {
    let lastStoreErrorAt = 0;
    processSlots = createExtractionSlots(extractionSlotLimit(env.BULWARK_MAX_CONCURRENT_EXTRACTIONS, DB_POOL_MAX), {
      reservations: fastify.hasDecorator('redis') ? redisAloneReservationStore(fastify.redis) : undefined,
      onAloneWaiting: (contractId, waitedMs) =>
        fastify.log.warn(
          { contractId, waitedMin: Math.round(waitedMs / 60_000) },
          `bulwark run-extraction: a contract that must run alone has waited ${Math.round(waitedMs / 60_000)} min for a replica with no other extraction running`,
        ),
      onStoreError: (err) => {
        // At most one line a minute while Redis is unreachable.
        if (Date.now() - lastStoreErrorAt < 60_000) return;
        lastStoreErrorAt = Date.now();
        fastify.log.warn({ err }, 'bulwark run-extraction: the shared run-alone reservation is unavailable (Redis); this replica is using its own until it is back');
      },
    });
  }
  return processSlots;
}

/**
 * SIGTERM (#463): refuse new extraction starts and give every in-flight background run up within
 * `budgetMs` (run row 'interrupted', claim expired so the next re-drive tick restarts it), so a
 * deploy or restart is never counted as a crashing document.
 */
export async function stopBackgroundExtractions(budgetMs: number): Promise<{ interrupted: number; pending: number }> {
  if (!processSlots) return { interrupted: 0, pending: 0 };
  return processSlots.interruptAll(budgetMs);
}

export interface InternalRoutesOptions {
  /** Tests pass their own; the server uses the one per-process set. */
  extractionSlots?: ExtractionSlots;
}

export default async function internalRoutes(fastify: FastifyInstance, opts: InternalRoutesOptions = {}) {
  const extractionSlots = opts.extractionSlots ?? extractionSlotsForProcess(fastify);
  fastify.log.info(
    { limit: extractionSlots.limit, poolMax: DB_POOL_MAX },
    `bulwark: at most ${extractionSlots.limit} background extraction(s) per process`,
  );

  // Ingest-trigger from bolt-api. Fails CLOSED when INTERNAL_SERVICE_SECRET is empty (S4/SN2),
  // then durably persists to bulwark_ingest_events and enqueues the firing drain.
  fastify.post('/internal/events', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const parsed = bulwarkIngestEventSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid ingest event',
          details: parsed.error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
          request_id: request.id,
        },
      });
    }
    const result = await withOrgScope(parsed.data.org_id, () => writeIngestEvent(parsed.data));
    request.log.info(
      {
        org_id: parsed.data.org_id,
        source: parsed.data.source,
        event_type: parsed.data.event_type,
        deduped: result.deduped,
        enqueued: result.enqueued,
      },
      'bulwark /internal/events persisted to inbox',
    );
    return reply.status(202).send({ data: { accepted: true, ...result } });
  });

  // ── Engine-invocation routes (spec §9.2 / the M6 brief). Worker jobs are thin HTTP callers
  // that hit these so all engine logic lives in bulwark-api. All fail closed on empty secret. ──

  // Run the checkpointed extraction engine for a contract. The worker reads the Bin bytes via
  // @bigbluebam/storage and POSTs the extracted text + hash here (spec §4.1).
  //
  // #426: the body carries the whole contract text, so the route takes the shared cap instead of
  // Fastify's 1 MiB default (which 413'd a large contract on every retry). The engine claims the
  // contract, so a worker retry of a call that is still running answers 200 { status:
  // 'in_progress' } and starts nothing; an unknown contract is a 404 the worker does not retry.
  //
  // #434: start-and-return. The route claims the contract, prepares the run and answers 202
  // { status: 'started', run_id } at once; the chunk loop runs in the background in its own org
  // scope, and the worker polls /internal/extraction-status. Holding the request open for the
  // whole run hit Node fetch's 300 s headers timeout on any contract of a few chunks. 200 answers
  // (skipped, in_progress, already_ran) started nothing.
  fastify.post('/internal/run-extraction', { bodyLimit: BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    // #456: the shared contract, so a malformed org id is a 400 here and never reaches set_config.
    const parsed = bulwarkRunExtractionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendValidationError(reply, request.id, 'Invalid run-extraction request', parsed.error);
    const body = parsed.data;
    const orgId = body.org_id;
    const contractId = body.contract_id;
    const sourceText = body.source_text;
    const sourceDocHash = body.source_doc_hash;
    const requestedMs = body.requested_at ? Date.parse(body.requested_at) : Number.NaN;
    // #450: take a slot BEFORE claiming the contract. With none free the start answers a
    // retryable 429 and the worker backs off, so excess work waits in BullMQ, not in the pool.
    // #463: a contract confined to running alone needs the process to itself; a stopping process
    // starts nothing (the worker defers and another replica takes it).
    const alone = extractionSlots.closed()
      ? false
      : await withOrgScope(orgId, () => extractionRunsAlone(db, orgId, contractId));
    const releaseSlot = await extractionSlots.tryAcquire({ alone, contractId });
    if (!releaseSlot) {
      request.log.warn(
        { orgId, contractId, alone, closing: extractionSlots.closed(), active: extractionSlots.active(), limit: extractionSlots.limit },
        extractionSlots.closed()
          ? 'bulwark run-extraction: this process is stopping; asking the worker to retry later'
          : alone
            ? 'bulwark run-extraction: this contract must run alone and other extractions are running; asking the worker to retry later'
            : 'bulwark run-extraction: at the per-process extraction cap; asking the worker to retry later',
      );
      return reply
        .status(429)
        .header('retry-after', String(Math.ceil(EXTRACTION_CAPACITY_RETRY_AFTER_MS / 1000)))
        .send({
          error: {
            code: 'EXTRACTION_CAPACITY',
            message: 'This service is already running as many extractions as it allows; retry shortly',
            details: [
              {
                active: extractionSlots.active(),
                limit: extractionSlots.limit,
                retry_after_ms: EXTRACTION_CAPACITY_RETRY_AFTER_MS,
              } satisfies BulwarkExtractionCapacityDetail,
            ],
            request_id: request.id,
          },
        });
    }
    let begun: Awaited<ReturnType<typeof beginExtraction>>;
    try {
      begun = await withOrgScope(orgId, () =>
        beginExtraction({
          orgId,
          contractId,
          sourceText,
          sourceDocHash,
          providerIdOverride: body.provider_id ?? undefined,
          requestedAt: Number.isFinite(requestedMs) ? new Date(requestedMs) : null,
        }),
      );
    } catch (err) {
      releaseSlot();
      throw err;
    }
    if (!begun.started) releaseSlot();
    if (!begun.started) {
      if (begun.result.status === 'not_found') {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Contract not found', details: [], request_id: request.id },
        });
      }
      if (begun.result.status === 'busy') {
        // #436: a run of a different version of the document holds the claim. Retryable: the
        // worker backs off and extracts this version once that run releases the claim.
        // #451: the details carry the live run's progress, so the worker sizes its wait from the
        // run it waits on (not from its own text); this version is recorded on the contract and
        // re-queued when that run ends.
        const holder = begun.result.holder ?? null;
        const chunkCount = holder?.chunk_count ?? null;
        const lastChunk = holder?.last_processed_chunk ?? -1;
        const detail = {
          run_id: begun.result.run_id,
          chunk_count: chunkCount,
          last_processed_chunk: lastChunk,
          remaining_chunks: chunkCount === null ? null : Math.max(0, chunkCount - (lastChunk + 1)),
        } satisfies BulwarkExtractionBusyDetail;
        return reply.status(409).send({
          error: {
            code: 'EXTRACTION_BUSY',
            message: 'Another version of this contract is being extracted; this version runs after it',
            details: [detail],
            request_id: request.id,
          },
        });
      }
      return reply.send({ data: begun.result });
    }
    // The background run binds the org per database step itself (#450): it holds no connection
    // while it waits on the AI. Its slot is released when it ends, however it ends.
    const runId = begun.runId;
    const done = begun
      .finish()
      .then(
        (r) => fastify.log.info({ orgId, contractId, runId, status: r.status }, 'bulwark run-extraction: background run finished'),
        (err) => fastify.log.error({ err, orgId, contractId, runId }, 'bulwark run-extraction: background run failed'),
      )
      .finally(releaseSlot);
    // #463: reachable from SIGTERM until it ends.
    extractionSlots.track(runId, begun.interrupt, done);
    const started = {
      status: 'started',
      run_id: runId,
      obligations_extracted: 0,
      low_confidence_count: 0,
    } satisfies BulwarkRunExtractionResult;
    return reply.status(202).send({ data: started });
  });

  // The worker's poll of a started extraction (#434): the run's progress and outcome. `live` is
  // false when the run row says running but its claim is gone or stale (bulwark-api stopped
  // mid-run); the stale-claim re-drive tick re-enqueues such a contract.
  fastify.post('/internal/extraction-status', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const parsed = bulwarkExtractionStatusRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendValidationError(reply, request.id, 'Invalid extraction-status request', parsed.error);
    const { org_id: orgId, contract_id: contractId, run_id: runId } = parsed.data;
    const status = await withOrgScope(orgId, () => extractionRunStatus(orgId, contractId, runId));
    if (!status) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Extraction run not found', details: [], request_id: request.id },
      });
    }
    return reply.send({ data: status });
  });

  // #465: the worker ended a job before it could start the extraction (no stored file, the file is
  // gone, the text is over the body cap, or a 4xx start). Record the plain-words reason on the
  // contract, set a never-extracted contract failed, and clear the waiting version the job covered,
  // so the re-drive does not re-queue (and re-download) it every five minutes forever.
  fastify.post('/internal/extraction-not-started', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const parsed = bulwarkExtractionNotStartedRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendValidationError(reply, request.id, 'Invalid extraction-not-started request', parsed.error);
    const { org_id: orgId, contract_id: contractId, reason, requested_at: requestedAt } = parsed.data;
    const outcome = await withOrgScope(orgId, () =>
      recordExtractionNotStarted(db, orgId, contractId, reason, new Date(requestedAt)),
    );
    request.log.warn(
      { orgId, contractId, reason, ...outcome },
      `bulwark extraction-not-started: the extraction could not start (${reason}); the reason is shown on the contract`,
    );
    return reply.send({ data: outcome satisfies BulwarkExtractionNotStartedResult });
  });

  // Drain one durably-inboxed event against armed obligations (spec §4.2). Idempotent via the
  // deterministic arm key.
  fastify.post('/internal/drain-event', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const parsed = bulwarkDrainEventRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendValidationError(reply, request.id, 'Invalid drain-event request', parsed.error);
    const { org_id: orgId, ingest_event_id: ingestEventId } = parsed.data;
    const result = await withOrgScope(orgId, () => drainIngestEvent(orgId, ingestEventId));
    return reply.send({ data: result });
  });

  // Scheduled radar sweep across orgs (spec §4.3): pending-inbox drain, risk detection,
  // CAS-guarded capped auto-draft, missed detection, calendar/recurring arming.
  fastify.post('/internal/radar-sweep', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const sweep = bulwarkSweepRequestSchema.safeParse(request.body ?? {});
    if (!sweep.success) return sendValidationError(reply, request.id, 'Invalid sweep request', sweep.error);
    const scope = sweep.data.organization_id;
    const summary = await sweepAllOrgs(fastify, 'radar-sweep', scope, radarSweep);
    return reply.send({ data: summary });
  });

  // Scheduled state-reconcile across orgs (spec §4.5 / STJ1): re-derive clocks from source
  // state for state-reflecting bindings + rebuild the Redis gate.
  fastify.post('/internal/state-reconcile', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const sweep = bulwarkSweepRequestSchema.safeParse(request.body ?? {});
    if (!sweep.success) return sendValidationError(reply, request.id, 'Invalid sweep request', sweep.error);
    const scope = sweep.data.organization_id;
    const summary = await sweepAllOrgs(fastify, 'state-reconcile', scope, stateReconcile);
    return reply.send({ data: summary });
  });

  // Scheduled gate-reconcile (spec §6 / STJ3): rebuild the per-org dispatch gate cache.
  fastify.post('/internal/gate-reconcile', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const sweep = bulwarkSweepRequestSchema.safeParse(request.body ?? {});
    if (!sweep.success) return sendValidationError(reply, request.id, 'Invalid sweep request', sweep.error);
    const scope = sweep.data.organization_id;
    if (scope) {
      const members = await withOrgScope(scope, () => rebuildGate(scope));
      return reply.send({ data: { orgs: 1, members } });
    }
    const summary = await rebuildAllGates();
    return reply.send({ data: summary });
  });

  // Stale-claim re-drive (#432). A contract whose extraction claim went stale lost its holder
  // (bulwark-api died or was redeployed mid-run) and would stay `running` until someone
  // re-extracted it by hand. The worker's five-minute bulwark-extract-redrive tick calls this and
  // re-enqueues each contract returned; the stale claim is reclaimable, so the new job runs.
  fastify.post('/internal/extraction-redrive', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const sweep = bulwarkSweepRequestSchema.safeParse(request.body ?? {});
    if (!sweep.success) return sendValidationError(reply, request.id, 'Invalid sweep request', sweep.error);
    const scope = sweep.data.organization_id;
    // #451: also every contract with a newer document version waiting and no claim held, so a
    // waiting version whose re-queue was lost (or whose run's process died) is never dropped.
    // #464: and every never-extracted contract left in `pending` with no claim and no waiting version
    // (its only job was lost), which the worker re-queues when no live job exists for it.
    const orgIds = scope
      ? [scope]
      : [
          ...new Set([
            ...(await orgsWithStaleExtractionClaims(db)),
            ...(await orgsWithPendingExtractions(db)),
            ...(await orgsWithStrandedExtractions(db)),
          ]),
        ];
    const contracts: BulwarkStaleExtraction[] = [];
    for (const orgId of orgIds) {
      try {
        const [stale, pending, stranded] = await withOrgScope(orgId, async () => [
          await listStaleExtractionClaims(db, orgId),
          await listPendingExtractions(db, orgId),
          await listStrandedExtractions(db, orgId),
        ] as const);
        for (const s of stale) contracts.push({ org_id: orgId, ...s, reason: 'stale_claim' });
        for (const p of pending) {
          contracts.push({ org_id: orgId, contract_id: p.contract_id, claimed_at: p.pending_at, reason: 'pending_version' });
        }
        for (const s of stranded) {
          contracts.push({ org_id: orgId, contract_id: s.contract_id, claimed_at: s.since, reason: 'stranded_pending' });
        }
      } catch (err) {
        fastify.log.error({ err, orgId }, 'bulwark extraction-redrive: org failed');
      }
    }
    fastify.log.info(
      { orgs: orgIds.length, contracts: contracts.length },
      `bulwark extraction-redrive: ${contracts.length} contract(s) with a stale extraction claim, a waiting version, or a stranded pending extraction`,
    );
    return reply.send({ data: { contracts } satisfies BulwarkExtractionRedriveResult });
  });

  // Scheduled retention (spec §4.5 / STJ7): purge discharged deadlines + inbox past the coupled
  // floor. missed/waived/voided + all risks kept forever.
  fastify.post('/internal/retention', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const sweep = bulwarkSweepRequestSchema.safeParse(request.body ?? {});
    if (!sweep.success) return sendValidationError(reply, request.id, 'Invalid sweep request', sweep.error);
    const scope = sweep.data.organization_id;
    const summary = await sweepAllOrgs(fastify, 'retention', scope, retentionSweep);
    return reply.send({ data: summary });
  });

  // proposal.decided delivery (spec 2.2 / 5.4). Idempotent: the send executors are CAS-guarded.
  fastify.post('/internal/proposal-decided', async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return reply;
    const envelope = (request.body ?? {}) as ProposalDecidedEnvelope;
    const orgId = envelope.payload?.org?.id ?? envelope.org_id;
    // #456: the envelope is bolt-api's and its handler tolerates missing fields, but an org id
    // that is not a uuid must be a 400 here, not a 500 out of set_config.
    if (orgId && !uuidSchema.safeParse(orgId).success) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'org id is not a uuid', details: [{ path: 'org_id', message: 'Invalid uuid' }], request_id: request.id },
      });
    }
    try {
      // No org means the handler ignores the event without a query; otherwise bind it (#432).
      const result = orgId
        ? await withOrgScope(orgId, () => handleProposalDecided(envelope))
        : await handleProposalDecided(envelope);
      return { data: result };
    } catch (err) {
      request.log.error({ err }, 'bulwark proposal-decided handler failed');
      return reply.status(500).send({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'proposal-decided processing failed',
          details: [],
          request_id: request.id,
        },
      });
    }
  });
}
