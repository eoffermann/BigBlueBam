/**
 * Bulwark stale-extraction re-drive (#432). Repeatable cron every 5 min, the
 * bastion-evaluate-tick-5min pattern.
 *
 * An extraction claims its contract and heartbeats the claim after every chunk. If bulwark-api
 * dies or is redeployed mid-run, the heartbeats stop, the contract stays `running`, and nothing
 * re-queues it: before this tick it stayed that way until someone re-extracted by hand. This job
 * asks bulwark-api (POST /v1/internal/extraction-redrive) for the contracts whose claim went stale
 * and enqueues a bulwark-extract-obligations job for each. The stale claim is reclaimable, so the
 * new job runs.
 *
 * Each add passes a deterministic, colon-free jobId built from the contract id and the stale claim
 * time (bulwarkExtractRedriveJobId), so a tick that fires again before the job claims the contract
 * adds nothing new.
 */
import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';
import {
  BULWARK_EXTRACT_JOB_OPTS,
  type BulwarkExtractObligationsJobData,
  type BulwarkStaleExtraction,
  type BulwarkSweepJobData,
  bulwarkExtractPendingJobId,
  bulwarkExtractRedriveJobId,
  bulwarkExtractionRedriveResultSchema,
} from '@bigbluebam/shared';
import { parseBulwarkData, type postBulwark } from './bulwark-shared.js';

export interface ExtractRedriveDeps {
  post: typeof postBulwark;
  queue: Pick<Queue<BulwarkExtractObligationsJobData>, 'add'>;
}

export async function processBulwarkExtractRedriveJob(
  job: Job<BulwarkSweepJobData>,
  logger: Logger,
  deps: ExtractRedriveDeps,
): Promise<number> {
  const started = Date.now();
  const scope = job.data?.organization_id;
  logger.info({ jobId: job.id, scope }, 'bulwark-extract-redrive: checking for extractions whose claim went stale');
  const res = await deps.post('/v1/internal/extraction-redrive', scope ? { organization_id: scope } : {}, 60_000);
  // #456: the shared re-drive contract; a mismatch fails the tick loudly rather than enqueuing nothing.
  const contracts: BulwarkStaleExtraction[] = parseBulwarkData(
    bulwarkExtractionRedriveResultSchema,
    res,
    'extraction-redrive answer',
  ).contracts;
  for (const [i, c] of contracts.entries()) {
    // #451: a waiting document version uses the same jobId bulwark-api adds when the run it waited
    // on ends, so the two never queue it twice.
    const pending = c.reason === 'pending_version';
    await deps.queue.add(
      'extract',
      { org_id: c.org_id, contract_id: c.contract_id },
      {
        jobId: pending ? bulwarkExtractPendingJobId(c.contract_id, c.claimed_at) : bulwarkExtractRedriveJobId(c.contract_id, c.claimed_at),
        ...BULWARK_EXTRACT_JOB_OPTS,
      },
    );
    logger.info(
      { org_id: c.org_id, contract_id: c.contract_id, claimed_at: c.claimed_at, reason: c.reason ?? 'stale_claim' },
      `bulwark-extract-redrive: re-enqueued ${i + 1}/${contracts.length} (${pending ? 'a newer document version was waiting' : 'its extraction claim went stale'})`,
    );
  }
  logger.info(
    { jobId: job.id, enqueued: contracts.length, elapsedMs: Date.now() - started },
    'bulwark-extract-redrive: complete',
  );
  return contracts.length;
}
