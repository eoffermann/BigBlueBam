import { describe, expect, it, vi } from 'vitest';
import {
  redriveStrandedExtractions,
  type ExtractionRedriveDeps,
  type RedriveCandidate,
} from '../src/services/engines/extraction-redrive.engine.js';

// #500: an extraction job that gave up while its SOW's virus scan was pending was never re-queued
// once the scan finished. The claim-reap tick now re-drives such engagements, at most one job per
// engagement: one that still has a live job (deferring on its scan, or between attempts) is left
// alone, and a second tick finds the first tick's job live.

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ENG_1 = '66666666-6666-4666-8666-666666666666';
const ENG_2 = '77777777-7777-4777-8777-777777777777';

const log = { info: vi.fn(), warn: vi.fn() };

/** A queue stand-in: enqueued jobs stay live until the test says they ran. */
function fakeDeps(byOrg: Record<string, RedriveCandidate[]>, opts: { enqueueOk?: boolean } = {}) {
  const live = new Set<string>();
  const enqueued: Array<{ organization_id: string; engagement_id: string }> = [];
  const deps: ExtractionRedriveDeps = {
    orgIds: vi.fn(async () => Object.keys(byOrg)),
    candidates: vi.fn(async (orgId: string) => byOrg[orgId] ?? []),
    liveEngagementIds: vi.fn(async () => new Set(live)),
    enqueue: vi.fn(async (data) => {
      if (opts.enqueueOk === false) return false;
      enqueued.push(data);
      live.add(data.engagement_id);
      return true;
    }),
  };
  return { deps, live, enqueued };
}

const awaiting = (engagement_id: string, scan: string | null = 'clean'): RedriveCandidate => ({
  engagement_id,
  extraction_status: 'awaiting_scan',
  version_scan_status: scan,
});

describe('burn extraction re-drive (#500)', () => {
  it('re-queues an engagement whose scan resolved after its job gave up', async () => {
    const { deps, enqueued } = fakeDeps({ [ORG_A]: [awaiting(ENG_1)] });
    const res = await redriveStrandedExtractions(null, log, deps);
    expect(enqueued).toEqual([{ organization_id: ORG_A, engagement_id: ENG_1 }]);
    expect(res).toMatchObject({ orgs: 1, candidates: 1, enqueued: 1, skipped_live: 0, enqueue_failed: 0 });
  });

  it('never queues a second job: an engagement with a live job is skipped, on this tick and the next', async () => {
    const { deps, live, enqueued } = fakeDeps({ [ORG_A]: [awaiting(ENG_1), awaiting(ENG_2)] });
    live.add(ENG_2); // still deferring on its scan
    await redriveStrandedExtractions(null, log, deps);
    expect(enqueued.map((e) => e.engagement_id)).toEqual([ENG_1]);

    // The engagement is still listed (its job has not run yet), but its job is live now.
    const second = await redriveStrandedExtractions(null, log, deps);
    expect(enqueued).toHaveLength(1);
    expect(second).toMatchObject({ candidates: 2, enqueued: 0, skipped_live: 2 });
  });

  it('runs per org and scopes to one org when asked', async () => {
    const { deps, enqueued } = fakeDeps({
      [ORG_A]: [awaiting(ENG_1)],
      [ORG_B]: [{ engagement_id: ENG_2, extraction_status: 'pending', version_scan_status: 'clean' }],
    });
    await redriveStrandedExtractions(ORG_B, log, deps);
    expect(deps.orgIds).not.toHaveBeenCalled();
    expect(enqueued).toEqual([{ organization_id: ORG_B, engagement_id: ENG_2 }]);
  });

  it('does not read the queue when nothing is stranded', async () => {
    const { deps } = fakeDeps({ [ORG_A]: [], [ORG_B]: [] });
    const res = await redriveStrandedExtractions(null, log, deps);
    expect(deps.liveEngagementIds).not.toHaveBeenCalled();
    expect(res).toMatchObject({ orgs: 2, candidates: 0, enqueued: 0 });
  });

  it('counts an enqueue that Redis refused, so the next tick tries again', async () => {
    const { deps } = fakeDeps({ [ORG_A]: [awaiting(ENG_1)] }, { enqueueOk: false });
    const res = await redriveStrandedExtractions(null, log, deps);
    expect(res).toMatchObject({ enqueued: 0, enqueue_failed: 1 });
  });
});
