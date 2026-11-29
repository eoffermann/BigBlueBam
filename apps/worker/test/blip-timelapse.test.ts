import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageNotConfiguredError } from '@bigbluebam/storage';

// #481: since #469 a frame read throws on storage trouble instead of answering null, and one
// transient error on one frame failed the whole timelapse for good. A frame is now retried, then
// skipped and counted; only a run where no frame at all can be read fails.
const { downloadTimelapseFrames, FRAME_READ_ATTEMPTS } = await import('../src/jobs/blip-timelapse.job.js');

const quiet = { info: () => undefined, warn: () => undefined };
const slowDown = () => Object.assign(new Error('Please reduce your request rate'), { code: 'SlowDown' });
const opts = (read: (key: string) => Promise<Buffer | null>) => ({ read, retryDelaysMs: [0] });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'blip-timelapse-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('blip-timelapse frame download (#481)', () => {
  it('a transient error on one frame is retried and the frame lands', async () => {
    const calls = new Map<string, number>();
    const read = async (key: string) => {
      const n = (calls.get(key) ?? 0) + 1;
      calls.set(key, n);
      if (key === 'b' && n < FRAME_READ_ATTEMPTS) throw slowDown();
      return Buffer.from(key);
    };
    const res = await downloadTimelapseFrames(['a', 'b', 'c'], dir, quiet, opts(read));
    expect(res).toMatchObject({ frameCount: 3, framesFailed: 0, framesMissing: 0 });
    expect(calls.get('b')).toBe(FRAME_READ_ATTEMPTS);
    expect((await readFile(join(dir, 'frame_00001.jpg'))).toString()).toBe('b');
  });

  it('a frame that keeps failing is skipped and counted, and the rest still build', async () => {
    const calls = new Map<string, number>();
    const read = async (key: string) => {
      calls.set(key, (calls.get(key) ?? 0) + 1);
      if (key === 'b') throw slowDown();
      return key === 'gone' ? null : Buffer.from(key);
    };
    const res = await downloadTimelapseFrames(['a', 'b', 'gone', 'c'], dir, quiet, opts(read));
    expect(res).toMatchObject({ frameCount: 2, framesFailed: 1, framesMissing: 1 });
    expect(res.lastError).toMatch(/reduce your request rate/);
    expect(calls.get('b')).toBe(FRAME_READ_ATTEMPTS);
    // Frames are numbered without gaps, so ffmpeg's frame_%05d.jpg pattern reads them all.
    expect((await readdir(dir)).sort()).toEqual(['frame_00000.jpg', 'frame_00001.jpg']);
    expect((await readFile(join(dir, 'frame_00001.jpg'))).toString()).toBe('c');
  });

  it('when no frame can be read the result says so (the job then fails with the storage error)', async () => {
    const res = await downloadTimelapseFrames(['a', 'b'], dir, quiet, opts(() => Promise.reject(slowDown())));
    expect(res).toMatchObject({ frameCount: 0, framesFailed: 2 });
    expect(res.lastError).toMatch(/reduce your request rate/);
  });

  it('storage not being configured is thrown at once, not retried per frame', async () => {
    let calls = 0;
    const read = async () => {
      calls += 1;
      throw new StorageNotConfiguredError();
    };
    await expect(downloadTimelapseFrames(['a', 'b'], dir, quiet, opts(read))).rejects.toBeInstanceOf(StorageNotConfiguredError);
    expect(calls).toBe(1);
  });
});
