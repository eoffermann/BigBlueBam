import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import {
  BULWARK_EXTRACT_JOB_OPTS,
  type BulwarkSweepJobData,
  bulwarkExtractPendingJobId,
  bulwarkExtractRedriveJobId,
  bulwarkExtractStrandedJobId,
} from '@bigbluebam/shared';
import { processBulwarkExtractRedriveJob } from '../src/jobs/bulwark-extract-redrive.job.js';

// #432: an extraction whose bulwark-api process died mid-run kept its contract `running` with a
// stale claim and nothing re-queued it. The five-minute re-drive tick asks bulwark-api for those
// contracts and re-enqueues each with a deterministic, colon-free jobId.

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = { id: 'tick-1', data: {} } as unknown as Job<BulwarkSweepJobData>;

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const stale = [
  { org_id: ORG_A, contract_id: '11111111-1111-4111-8111-111111111111', claimed_at: '2026-11-29T10:00:00.000Z' },
  { org_id: ORG_B, contract_id: '22222222-2222-4222-8222-222222222222', claimed_at: '2026-11-29T10:01:30.500Z' },
];

describe('bulwark-extract-redrive tick (#432)', () => {
  it('re-enqueues every stale-claimed contract on the extract queue with a deterministic jobId', async () => {
    const post = vi.fn(async () => ({ ok: true, status: 200, data: { data: { contracts: stale } } }));
    const add = vi.fn(async () => undefined);
    const n = await processBulwarkExtractRedriveJob(job, logger, { post, queue: { add } as never });

    expect(n).toBe(2);
    expect(post).toHaveBeenCalledWith('/v1/internal/extraction-redrive', {}, 60_000);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenNthCalledWith(
      1,
      'extract',
      { org_id: ORG_A, contract_id: stale[0]?.contract_id },
      { jobId: `bulwark-extract-redrive-${stale[0]?.contract_id}-${Date.parse('2026-11-29T10:00:00.000Z')}`, ...BULWARK_EXTRACT_JOB_OPTS },
    );
    for (const call of add.mock.calls as unknown as Array<[string, unknown, { jobId: string }]>) {
      expect(call[2].jobId).not.toContain(':');
    }
  });

  it('builds the same jobId on a second tick for the same stale claim, and a new one for a newer claim', () => {
    const id = stale[0]?.contract_id ?? '';
    expect(bulwarkExtractRedriveJobId(id, '2026-11-29T10:00:00.000Z')).toBe(
      bulwarkExtractRedriveJobId(id, '2026-11-29T10:00:00.000Z'),
    );
    expect(bulwarkExtractRedriveJobId(id, '2026-11-29T10:00:00.000Z')).not.toBe(
      bulwarkExtractRedriveJobId(id, '2026-11-29T10:20:00.000Z'),
    );
    expect(() => bulwarkExtractRedriveJobId(id, 'not a time')).toThrow();
  });

  it('#451: re-queues a waiting document version under the jobId bulwark-api uses for the same refusal', async () => {
    const contract = '33333333-3333-4333-8333-333333333333';
    const pendingAt = '2026-11-29T11:00:00.000Z';
    const post = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { data: { contracts: [{ org_id: ORG_C, contract_id: contract, claimed_at: pendingAt, reason: 'pending_version' }] } },
    }));
    const add = vi.fn(async () => undefined);
    expect(await processBulwarkExtractRedriveJob(job, logger, { post, queue: { add } as never })).toBe(1);
    expect(add).toHaveBeenCalledWith(
      'extract',
      { org_id: ORG_C, contract_id: contract },
      { jobId: bulwarkExtractPendingJobId(contract, pendingAt), ...BULWARK_EXTRACT_JOB_OPTS },
    );
    expect(bulwarkExtractPendingJobId(contract, pendingAt)).toBe(`bulwark-extract-pending-${contract}-${Date.parse(pendingAt)}`);
  });

  it('#464: re-queues a contract stranded in pending only when no live job for it exists', async () => {
    const stranded = '44444444-4444-4444-8444-444444444444';
    const queued = '55555555-5555-4555-8555-555555555555';
    const since = '2026-11-29T09:00:00.000Z';
    const post = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: {
        data: {
          contracts: [
            { org_id: ORG_A, contract_id: stranded, claimed_at: since, reason: 'stranded_pending' },
            { org_id: ORG_A, contract_id: queued, claimed_at: since, reason: 'stranded_pending' },
          ],
        },
      },
    }));
    const add = vi.fn(async () => undefined);
    // The bulk upload's other contract still has a job deferring at the cap (delayed).
    const getJobs = vi.fn(async () => [{ data: { org_id: ORG_A, contract_id: queued } }]);
    const tick = Date.parse('2026-11-29T12:07:31.000Z');
    const n = await processBulwarkExtractRedriveJob(job, logger, { post, queue: { add, getJobs } as never, now: () => tick });
    expect(n).toBe(1);
    expect(getJobs).toHaveBeenCalledWith(expect.arrayContaining(['waiting', 'delayed', 'active', 'prioritized']));
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      'extract',
      { org_id: ORG_A, contract_id: stranded },
      { jobId: bulwarkExtractStrandedJobId(stranded, tick), ...BULWARK_EXTRACT_JOB_OPTS },
    );
    // Same minute: same id (a doubled tick adds one job); a later tick gets a fresh id.
    expect(bulwarkExtractStrandedJobId(stranded, tick)).toBe(bulwarkExtractStrandedJobId(stranded, tick + 20_000));
    expect(bulwarkExtractStrandedJobId(stranded, tick)).not.toBe(bulwarkExtractStrandedJobId(stranded, tick + 5 * 60_000));
    expect(bulwarkExtractStrandedJobId(stranded, tick)).not.toContain(':');
  });

  it('#464: does not scan the queue when nothing is stranded', async () => {
    const post = vi.fn(async () => ({ ok: true, status: 200, data: { data: { contracts: stale } } }));
    const getJobs = vi.fn(async () => []);
    await processBulwarkExtractRedriveJob(job, logger, { post, queue: { add: vi.fn(async () => undefined), getJobs } as never });
    expect(getJobs).not.toHaveBeenCalled();
  });

  it('enqueues nothing when no claim is stale, and passes a scoped org through', async () => {
    const post = vi.fn(async () => ({ ok: true, status: 200, data: { data: { contracts: [] } } }));
    const add = vi.fn(async () => undefined);
    const scoped = { id: 'tick-2', data: { organization_id: ORG_A } } as unknown as Job<BulwarkSweepJobData>;
    expect(await processBulwarkExtractRedriveJob(scoped, logger, { post, queue: { add } as never })).toBe(0);
    expect(post).toHaveBeenCalledWith('/v1/internal/extraction-redrive', { organization_id: ORG_A }, 60_000);
    expect(add).not.toHaveBeenCalled();
  });
});
