import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// #486: during a storage outage the #481 retry turned a fast failure into hours of work on a
// concurrency-1 queue (3 reads plus 1.25 s of sleep per frame, for up to 5000 frames, and no
// per-read timeout), and a run that skipped frames ended a silent `ready`. Each read is now
// bounded, FRAME_FAILURE_BREAKER frames failing in a row stops the run with a plain message, and
// a video with gaps is `ready` with a warning that counts them.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/storage.js', () => ({ getObjectBuffer: vi.fn(), putObjectBuffer: vi.fn(async () => undefined) }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: vi.fn(async () => undefined),
}));
// ffmpeg stands in: write a small MP4 to the output path (the last argument) and exit 0.
vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill: () => void };
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    void writeFile(args[args.length - 1]!, Buffer.from('mp4')).then(() => child.emit('close', 0));
    return child;
  }),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const {
  downloadTimelapseFrames,
  processBlipTimelapseJob,
  FRAME_FAILURE_BREAKER,
  FRAME_READ_ATTEMPTS,
  TimelapseStorageUnavailableError,
} = await import('../src/jobs/blip-timelapse.job.js');

const quiet = { info: () => undefined, warn: () => undefined };
const refused = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9000'), { code: 'ECONNREFUSED' });

let dir: string;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(storage.getObjectBuffer).mockReset();
  dir = await mkdtemp(join(tmpdir(), 'blip-breaker-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('frame download breaker and timeout (#486)', () => {
  it(`stops after ${FRAME_FAILURE_BREAKER} frames fail in a row instead of reading all of them`, async () => {
    const keys = Array.from({ length: 500 }, (_, i) => `f${i}`);
    let reads = 0;
    const read = async () => {
      reads += 1;
      throw refused();
    };
    const err = await downloadTimelapseFrames(keys, dir, quiet, { read, retryDelaysMs: [0] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimelapseStorageUnavailableError);
    expect(err).toMatchObject({ framesHandled: FRAME_FAILURE_BREAKER, total: 500 });
    expect(reads).toBe(FRAME_FAILURE_BREAKER * FRAME_READ_ATTEMPTS);
  });

  it('a frame that reads, or that storage says is gone, resets the run of failures', async () => {
    // Fail 9 of every 10 frames: never 10 in a row, so the run finishes and skips them.
    const keys = Array.from({ length: 40 }, (_, i) => `f${i}`);
    const read = async (key: string) => {
      const n = Number(key.slice(1));
      if (n % 10 === 9) return n % 20 === 9 ? null : Buffer.from(key);
      throw refused();
    };
    const res = await downloadTimelapseFrames(keys, dir, quiet, { read, retryDelaysMs: [0] });
    expect(res).toMatchObject({ frameCount: 2, framesMissing: 2, framesFailed: 36 });
  });

  it('a read that hangs is cut off by the per-read timeout and counted as a failure', async () => {
    const read = (key: string) =>
      key === 'hang' ? new Promise<Buffer | null>(() => undefined) : Promise.resolve(Buffer.from(key));
    const started = Date.now();
    const res = await downloadTimelapseFrames(['a', 'hang', 'b'], dir, quiet, {
      read,
      retryDelaysMs: [0],
      readTimeoutMs: 20,
    });
    expect(res).toMatchObject({ frameCount: 2, framesFailed: 1 });
    expect(res.lastError).toMatch(/did not answer get within/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('the job row after a degraded or stopped run (#486)', () => {
  const dialect = new PgDialect();
  interface Executed {
    text: string;
    params: unknown[];
  }
  function fakeDb(keys: string[]) {
    const executed: Executed[] = [];
    const db = {
      execute: vi.fn(async (q: SQL) => {
        const { sql: text, params } = dialect.sqlToQuery(q);
        const flat = text.replace(/\s+/g, ' ').trim();
        executed.push({ text: flat, params });
        if (/FROM blip_timelapse_jobs/.test(flat)) {
          return [{ id: 'j1', org_id: 'o1', tracked_app_id: 't1', report_type: null, params: {} }];
        }
        if (/FROM blip_entries/.test(flat)) return keys.map((k) => ({ payload: { screen_captures: [{ object_key: k }] } }));
        return [];
      }),
    };
    vi.mocked(getDb).mockReturnValue(db as never);
    return executed;
  }
  const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
  const logger = { ...silent, child: () => silent } as unknown as Logger;
  const job = { id: 'b1', data: { job_id: 'j1', org_id: 'o1', tracked_app_id: 't1' } } as unknown as Job<never>;
  const statusUpdate = (ex: Executed[], status: string) =>
    ex.filter((e) => e.text.startsWith(`UPDATE blip_timelapse_jobs SET status = '${status}'`)).at(-1);
  const systemErrors = (ex: Executed[]) => ex.filter((e) => e.text.startsWith('INSERT INTO system_errors'));

  it('a video that skipped frames is ready with a plain warning that counts them', async () => {
    const ex = fakeDb(['a', 'gone', 'b', 'c']);
    vi.mocked(storage.getObjectBuffer).mockImplementation(async (key: string) => (key === 'gone' ? null : Buffer.from(key)));
    await processBlipTimelapseJob(job, logger);
    const ready = statusUpdate(ex, 'ready');
    expect(ready?.text).toMatch(/error = \$\d+/);
    expect(ready?.params).toContain('Some frames could not be read from storage; 1 of 4 were skipped.');
  });

  it('a complete video is ready with no warning', async () => {
    const ex = fakeDb(['a', 'b']);
    vi.mocked(storage.getObjectBuffer).mockImplementation(async (key: string) => Buffer.from(key));
    await processBlipTimelapseJob(job, logger);
    const ready = statusUpdate(ex, 'ready');
    expect(ready).toBeDefined();
    expect(ready?.params.filter((p) => typeof p === 'string' && /frames/.test(p))).toEqual([]);
  });

  it('a run the breaker stopped fails with a plain message, and the storage error goes to system_errors', async () => {
    const keys = Array.from({ length: 200 }, (_, i) => `f${i}`);
    const ex = fakeDb(keys);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(refused());
    await processBlipTimelapseJob(job, logger);
    const failed = statusUpdate(ex, 'failed');
    expect(failed?.params).toContain(
      `Storage stopped answering while frames were read, so the timelapse was stopped after ${FRAME_FAILURE_BREAKER} of 200 frames. Try again later.`,
    );
    expect(JSON.stringify(failed?.params)).not.toContain('ECONNREFUSED');
    const [recorded] = systemErrors(ex);
    expect(recorded?.params).toContain('TIMELAPSE_STORAGE_UNAVAILABLE');
    expect(recorded?.params.some((p) => typeof p === 'string' && p.includes('ECONNREFUSED'))).toBe(true);
    // Only the first FRAME_FAILURE_BREAKER frames were tried.
    expect(vi.mocked(storage.getObjectBuffer).mock.calls.length).toBe(FRAME_FAILURE_BREAKER * FRAME_READ_ATTEMPTS);
  }, 60_000);
});
