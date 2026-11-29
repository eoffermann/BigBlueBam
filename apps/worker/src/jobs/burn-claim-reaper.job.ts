/**
 * Burn burn-claim-reaper (spec 8.1). Thin caller to burn-api's engine route, which also re-drives
 * stranded deliverable extractions (#500, extraction-redrive.engine.ts).
 */
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { BurnSweepJobData } from '@bigbluebam/shared';
import { runBurnSweep } from './burn-sweep-runner.js';

export async function processBurnClaimReaperJob(job: Job<BurnSweepJobData>, logger: Logger): Promise<void> {
  await runBurnSweep('burn-claim-reaper', '/v1/internal/engines/claim-reap', job, logger);
}
