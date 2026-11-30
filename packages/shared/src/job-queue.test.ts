import { describe, expect, it, vi } from 'vitest';
import { LIVE_JOB_STATES, liveJobKeys } from './job-queue.js';

// #504: the live-job check shared by the Bulwark (#464) and Burn (#500) extraction re-drives.

describe('liveJobKeys', () => {
  it('asks the queue for every state in which a job is still going to run', async () => {
    const getJobs = vi.fn(async () => []);
    await liveJobKeys({ getJobs }, (d: { id: string }) => d.id);
    expect(getJobs).toHaveBeenCalledWith([...LIVE_JOB_STATES]);
    // A deferring job sits in `delayed`; one between attempts too.
    expect(LIVE_JOB_STATES).toEqual(['waiting', 'delayed', 'active', 'prioritized', 'paused', 'waiting-children']);
  });

  it('collects the picked key of each job, skipping missing jobs, data and keys', async () => {
    const getJobs = vi.fn(async () => [
      { data: { engagement_id: 'e1' } },
      null,
      undefined,
      { data: null },
      { data: { engagement_id: '' } },
      { data: { engagement_id: 'e2' } },
      { data: { engagement_id: 'e1' } },
    ]);
    const keys = await liveJobKeys({ getJobs }, (d: { engagement_id: string }) => d.engagement_id);
    expect([...keys].sort()).toEqual(['e1', 'e2']);
  });

  it('throws when the queue cannot be read, so a re-drive enqueues nothing blind', async () => {
    const getJobs = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(liveJobKeys({ getJobs }, (d: { id: string }) => d.id)).rejects.toThrow('ECONNREFUSED');
  });
});
