import { describe, expect, it, vi } from 'vitest';
import { DelayedError } from 'bullmq';
import { deferJob, type DeferrableJob } from '../src/utils/job-deferral.js';

// #504: the one attempt-free deferral (moveToDelayed + DelayedError) that Burn's scan wait,
// Bulwark's capacity wait and Bastion's held-packet wait share. Each caller's own tests
// (burn-extract-scan-wait, bulwark-extract, bastion-m9-jobs) exercise it through the job; these
// pin the helper's contract directly.

type Data = { id: string; since?: number; count?: number };

function makeJob(data: Data, withMove = true) {
  const job = {
    data,
    updateData: vi.fn(async (d: Data) => {
      job.data = d;
    }),
    moveToDelayed: withMove ? vi.fn(async (_at: number, _token?: string) => {}) : undefined,
  };
  return job as typeof job & DeferrableJob<Data>;
}

const NOW = 1_800_000_000_000;
const now = () => NOW;
const windowed = { countKey: 'count', sinceKey: 'since', windowMs: 60_000, now } as const;

describe('deferJob: time window (#464 semantics)', () => {
  it('defers with DelayedError, stamps the stretch start, counts, and moves the job by the delay', async () => {
    const job = makeJob({ id: 'a' });
    const onDefer = vi.fn();
    const err = await deferJob(job, 'tok', { ...windowed, delayMs: 5_000, onDefer }).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(job.data).toEqual({ id: 'a', since: NOW, count: 1 });
    expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 5_000, 'tok');
    expect(onDefer).toHaveBeenCalledWith({ deferral: 1, waitingMs: 0, delayMs: 5_000 });
  });

  it('keeps the stretch start across deferrals and sizes the delay from the count so far', async () => {
    const job = makeJob({ id: 'a', since: NOW - 10_000, count: 3 });
    const delayMs = vi.fn((n: number) => 1_000 * 2 ** n);
    await expect(deferJob(job, 'tok', { ...windowed, delayMs })).rejects.toBeInstanceOf(DelayedError);
    expect(delayMs).toHaveBeenCalledWith(3);
    expect(job.data).toEqual({ id: 'a', since: NOW - 10_000, count: 4 });
    expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 8_000, 'tok');
  });

  it('past the window: does not defer, clears both keys so the next attempt starts afresh, and says why', async () => {
    const job = makeJob({ id: 'a', since: NOW - 60_000, count: 40 });
    const out = await deferJob(job, 'tok', { ...windowed, delayMs: 5_000 });
    expect(out).toEqual({ kind: 'budget_spent', deferrals: 40, waitingMs: 60_000 });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(job.data).toEqual({ id: 'a' });
    // The next attempt's first wait defers again instead of being burned.
    await expect(deferJob(job, 'tok', { ...windowed, delayMs: 5_000 })).rejects.toBeInstanceOf(DelayedError);
  });

  it('with no lock token: does not defer and leaves the stretch running unless asked to end it', async () => {
    const job = makeJob({ id: 'a', since: NOW - 1_000, count: 2 });
    expect(await deferJob(job, undefined, { ...windowed, delayMs: 5_000 })).toEqual({ kind: 'cannot_defer', deferrals: 2, waitingMs: 1_000 });
    expect(job.data).toEqual({ id: 'a', since: NOW - 1_000, count: 2 });
    expect(job.updateData).not.toHaveBeenCalled();

    expect((await deferJob(job, undefined, { ...windowed, delayMs: 5_000, endStretchWhenCannotDefer: true })).kind).toBe('cannot_defer');
    expect(job.data).toEqual({ id: 'a' });
  });

  it('a job without moveToDelayed cannot defer, and with no stretch to end writes nothing', async () => {
    const job = makeJob({ id: 'a' }, false);
    const out = await deferJob(job, 'tok', { ...windowed, delayMs: 5_000, endStretchWhenCannotDefer: true });
    expect(out.kind).toBe('cannot_defer');
    expect(job.updateData).not.toHaveBeenCalled();
  });
});

describe('deferJob: count budget (Bastion #326 semantics)', () => {
  const counted = { countKey: 'count', maxDeferrals: 2, delayMs: 30_000, requireToken: false, now } as const;

  it('defers without a lock token when requireToken is false, up to maxDeferrals, and never clears the count', async () => {
    const job = makeJob({ id: 'a' });
    await expect(deferJob(job, undefined, counted)).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30_000, undefined);
    await expect(deferJob(job, undefined, counted)).rejects.toBeInstanceOf(DelayedError);
    expect(job.data).toEqual({ id: 'a', count: 2 });

    const out = await deferJob(job, undefined, counted);
    expect(out).toEqual({ kind: 'budget_spent', deferrals: 2, waitingMs: 0 });
    expect(job.data).toEqual({ id: 'a', count: 2 });
    expect(job.moveToDelayed).toHaveBeenCalledTimes(2);
  });
});
