/**
 * The one "is a job for this row still going to run?" check (#504), shared by the worker (the
 * Bulwark extraction re-drive, #464) and burn-api (the Burn extraction re-drive, #500), which runs
 * it in-process on its claim-reap tick. A re-drive that skips this check queues a second job for a
 * row whose first job is only deferring (a deferral sits in `delayed`) or waiting between attempts.
 *
 * Server-only subpath (`@bigbluebam/shared/job-queue`), kept out of the browser-safe barrel. It
 * imports nothing from bullmq: the queue is typed structurally, so a bullmq `Queue` fits and
 * `@bigbluebam/shared` takes no bullmq dependency.
 *
 * scripts/lib/job-queue-single-source.test.mjs fails if the live-state list is written anywhere else.
 */

/** The BullMQ job states in which a job is still going to run. */
export const LIVE_JOB_STATES = ['waiting', 'delayed', 'active', 'prioritized', 'paused', 'waiting-children'] as const;
export type LiveJobState = (typeof LIVE_JOB_STATES)[number];

/** The part of a BullMQ `Queue` the check reads. */
export interface LiveJobsQueue<D> {
  getJobs(types: LiveJobState[]): Promise<ReadonlyArray<{ data?: D | null } | null | undefined>>;
}

/**
 * The keys (picked from each job's data, e.g. its engagement or contract id) of every job on the
 * queue that is still going to run. Throws when the queue cannot be read (Redis unreachable), so a
 * caller re-drives nothing rather than re-driving blind.
 */
export async function liveJobKeys<D>(queue: LiveJobsQueue<D>, pick: (data: D) => string | null | undefined): Promise<Set<string>> {
  const jobs = await queue.getJobs([...LIVE_JOB_STATES]);
  const out = new Set<string>();
  for (const job of jobs) {
    if (!job?.data) continue;
    const key = pick(job.data);
    if (key) out.add(key);
  }
  return out;
}
