import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Org users read blip_timelapse_jobs.error. Since #481 it carried the raw storage error text
// ("no frames could be downloaded (... last error: <storage message>)"), and any other failure
// stored the raw error (ffmpeg output, object keys). The row now gets a plain message; the raw
// error goes to the worker log and system_errors only.

// A binary that does not exist, so the ffmpeg step fails the same way on every machine.
process.env.FFMPEG_PATH = 'bbb-no-such-ffmpeg-for-tests';

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/storage.js', () => ({ getObjectBuffer: vi.fn(), putObjectBuffer: vi.fn() }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: vi.fn(async () => undefined),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const { processBlipTimelapseJob, timelapseFramesMessage, TIMELAPSE_BUILD_FAILED } = await import(
  '../src/jobs/blip-timelapse.job.js'
);

const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

const SECRET = 'AccessDenied: bucket bbb-prod-media key org-1/blip/captures/abc.jpg';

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
      if (/FROM blip_entries/.test(flat)) {
        return keys.map((k) => ({ payload: { screen_captures: [{ object_key: k }] } }));
      }
      return [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return executed;
}

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const logger = { ...quiet, child: () => quiet } as unknown as Logger;
const job = { id: 'b1', data: { job_id: 'j1', org_id: 'o1', tracked_app_id: 't1' } } as unknown as Job<never>;
const finalUpdate = (ex: Executed[]) => ex.filter((e) => /^UPDATE blip_timelapse_jobs SET status = 'failed'/.test(e.text)).at(-1);
const systemErrors = (ex: Executed[]) => ex.filter((e) => e.text.startsWith('INSERT INTO system_errors'));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(storage.getObjectBuffer).mockReset();
});

describe('blip-timelapse job error text', () => {
  it('when no frame can be read, the row says so plainly and the storage error goes to system_errors', async () => {
    const ex = fakeDb(['a', 'b']);
    vi.mocked(storage.getObjectBuffer).mockRejectedValue(new Error(SECRET));
    await processBlipTimelapseJob(job, logger);
    const failed = finalUpdate(ex);
    expect(failed?.params).toContain('No frames could be read from storage.');
    expect(JSON.stringify(failed?.params)).not.toContain('AccessDenied');
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.params).toContain('TIMELAPSE_FRAMES_UNREADABLE');
    expect(recorded[0]?.params.some((p) => typeof p === 'string' && p.includes(SECRET))).toBe(true);
  }, 20_000);

  it('a build failure stores a plain message, not the raw error', async () => {
    const ex = fakeDb(['a']);
    vi.mocked(storage.getObjectBuffer).mockResolvedValue(Buffer.from('frame'));
    await processBlipTimelapseJob(job, logger);
    const failed = finalUpdate(ex);
    expect(failed?.params).toContain(TIMELAPSE_BUILD_FAILED);
    expect(JSON.stringify(failed?.params)).not.toMatch(/bbb-no-such-ffmpeg|ENOENT/);
    const recorded = systemErrors(ex);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.params).toContain('TIMELAPSE_FAILED');
    expect(recorded[0]?.params.some((p) => typeof p === 'string' && /bbb-no-such-ffmpeg/.test(p))).toBe(true);
  });

  it('timelapseFramesMessage names counts, never error text', () => {
    const base = { frameCount: 0, framesMissing: 0, framesFailed: 0, lastError: SECRET };
    expect(timelapseFramesMessage({ ...base, framesFailed: 3 }, 3)).toBe('No frames could be read from storage.');
    expect(timelapseFramesMessage({ ...base, framesMissing: 3 }, 3)).toBe(
      'None of the matching screen captures are in storage any more.',
    );
    expect(timelapseFramesMessage({ ...base, frameCount: 7, framesFailed: 2, framesMissing: 1 }, 10)).toBe(
      'Some frames could not be read from storage; 3 of 10 were skipped.',
    );
    expect(timelapseFramesMessage({ ...base, frameCount: 10, lastError: null }, 10)).toBeNull();
  });
});
