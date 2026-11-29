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
  bulwarkExtractStrandedJobId,
  bulwarkExtractionRedriveResultSchema,
} from '@bigbluebam/shared';
import { parseBulwarkData, type postBulwark } from './bulwark-shared.js';

export interface ExtractRedriveDeps {
  post: typeof postBulwark;
  queue: Pick<Queue<BulwarkExtractObligationsJobData>, 'add' | 'getJobs'>;
  now?: () => number;
}

/** The job states in which a job for a contract is still going to run (#464). */
const LIVE_JOB_STATES = ['waiting', 'delayed', 'active', 'prioritized', 'paused', 'waiting-children'] as const;

// The contracts that already have a job that will run: a job deferring at the extraction cap sits
// in `delayed`, one between attempts too.
async function contractsWithLiveJobs(queue: ExtractRedriveDeps['queue']): Promise<Set<string>> {
  const jobs = await queue.getJobs([...LIVE_JOB_STATES]);
  const out = new Set<string>();
  for (const j of jobs) if (j?.data?.contract_id) out.add(j.data.contract_id);
  return out;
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
  // #464: a stranded pending contract is re-queued only when no live job for it exists (a bulk
  // upload's backlog is legitimately pending for hours while its jobs wait at the cap).
  const live = contracts.some((c) => c.reason === 'stranded_pending') ? await contractsWithLiveJobs(deps.queue) : new Set<string>();
  const tick = (deps.now ?? Date.now)();
  let enqueued = 0;
  for (const [i, c] of contracts.entries()) {
    const reason = c.reason ?? 'stale_claim';
    if (reason === 'stranded_pending' && live.has(c.contract_id)) {
      logger.info(
        { org_id: c.org_id, contract_id: c.contract_id, since: c.claimed_at },
        `bulwark-extract-redrive: ${i + 1}/${contracts.length} is pending with a job still queued; leaving it`,
      );
      continue;
    }
    // #451: a waiting document version uses the same jobId bulwark-api adds when the run it waited
    // on ends, so the two never queue it twice.
    const jobId =
      reason === 'pending_version'
        ? bulwarkExtractPendingJobId(c.contract_id, c.claimed_at)
        : reason === 'stranded_pending'
          ? bulwarkExtractStrandedJobId(c.contract_id, tick)
          : bulwarkExtractRedriveJobId(c.contract_id, c.claimed_at);
    await deps.queue.add('extract', { org_id: c.org_id, contract_id: c.contract_id }, { jobId, ...BULWARK_EXTRACT_JOB_OPTS });
    enqueued++;
    const why =
      reason === 'pending_version'
        ? 'a newer document version was waiting'
        : reason === 'stranded_pending'
          ? 'it was never extracted and no job for it is left'
          : 'its extraction claim went stale';
    logger.info(
      { org_id: c.org_id, contract_id: c.contract_id, claimed_at: c.claimed_at, reason },
      `bulwark-extract-redrive: re-enqueued ${i + 1}/${contracts.length} (${why})`,
    );
  }
  logger.info(
    { jobId: job.id, listed: contracts.length, enqueued, elapsedMs: Date.now() - started },
    'bulwark-extract-redrive: complete',
  );
  return enqueued;
}
