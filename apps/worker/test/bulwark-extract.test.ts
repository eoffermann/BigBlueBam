import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { DelayedError, UnrecoverableError } from 'bullmq';
import {
  BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES,
  LLM_CALL_TIMEOUT_MAX_MS,
  type BulwarkExtractObligationsJobData,
} from '@bigbluebam/shared';

// #426: the call deadline is sized from the chunk count, a 4xx or an oversized body fails once.
// #434: the job no longer holds one request open for the whole run (Node fetch cut it at 300 s):
// the start answers at once with the run id, which is saved on the job, and the job polls the run
// row. #437: a retry polls the saved run instead of starting again, and the start carries the job's
// creation time so the engine can answer already_ran.

const execute = vi.fn();
const getObjectBuffer = vi.fn();
// #447: jobs bind their org through utils/org-scope; run it as a pass-through over the fake db.
// The org the job bound, so the fake contract row's Bin asset is in the job's own org (#493).
const scope = vi.hoisted(() => ({ org: '' }));
vi.mock('../src/utils/org-scope.js', async () => {
  const base = (await import('./fixtures/org-scope-passthrough.js')).orgScopePassthrough();
  return {
    ...base,
    withOrgScope: async <T>(org: string, fn: () => Promise<T>): Promise<T> => {
      scope.org = org;
      return fn();
    },
  };
});
vi.mock('../src/utils/db.js', () => ({ getDb: () => ({ execute }) }));
vi.mock('../src/utils/document-read.js', async () => ({
  readBinDocument: (await import('./fixtures/document-read-over-buffer.js')).readBinDocumentOver((k) => getObjectBuffer(k)),
}));

const { processBulwarkExtractJob, extractionCallTimeoutMs, EXTRACT_TRANSIENT_MAX_CONSECUTIVE, EXTRACT_CAPACITY_DEFER_WINDOW_MS } = await import(
  '../src/jobs/bulwark-extract.job.js'
);
const { BulwarkHttpError, BulwarkContractError } = await import('../src/jobs/bulwark-shared.js');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const RUN = '33333333-3333-4333-8333-333333333333';
const ORG = '11111111-1111-4111-8111-111111111111';
const CONTRACT = '22222222-2222-4222-8222-222222222222';
const COUNTS = { obligations_extracted: 0, low_confidence_count: 0 };
const CREATED = Date.parse('2026-11-29T10:00:00.000Z');

function makeJob(data: BulwarkExtractObligationsJobData) {
  const job = {
    id: 'j1',
    attemptsMade: 0,
    timestamp: CREATED,
    data: { ...data },
    updateData: vi.fn(async (d: BulwarkExtractObligationsJobData) => {
      job.data = d;
    }),
  };
  return job;
}

type Answer = { status: number; body?: unknown } | Error;
// A stand-in for postBulwark that answers each call from a per-path script.
function poster(script: Record<string, Answer[]>) {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const post = vi.fn(async (path: string, body: Record<string, unknown>, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    const next = script[path]?.shift();
    if (!next) throw new Error(`unexpected call to ${path}`);
    if (next instanceof Error) throw next;
    if (next.status >= 300) throw new BulwarkHttpError(path, next.status, next.body);
    return { ok: true, status: next.status, data: next.body };
  });
  return { post, calls };
}
const status = (s: string, extra: Record<string, unknown> = {}) => ({
  status: 200,
  body: {
    data: {
      run_id: RUN,
      status: s,
      chunk_count: 3,
      last_processed_chunk: 1,
      obligations_extracted: 2,
      low_confidence_count: 0,
      error: null,
      live: true,
      ...extra,
    },
  },
});
const noSleep = async () => {};
const START = '/v1/internal/run-extraction';
const STATUS = '/v1/internal/extraction-status';
const NOT_STARTED = '/v1/internal/extraction-not-started';
const notStartedOk = { status: 200, body: { data: { recorded: true, marked_failed: true, cleared_pending_version: true } } };

/** The contract row the job reads: its Bin asset's current version, with that version's own verdict (#493). */
const contractRow = (versionScanStatus: string | null = 'clean', assetOrg = ORG) => ({
  bin_asset_id: 'a-1',
  object_key: 'contracts/c-1.txt',
  content_type: 'text/plain',
  asset_id: 'a-1',
  asset_org_id: assetOrg,
  version_id: 'v-1',
  version_asset_id: 'a-1',
  version_scan_status: versionScanStatus,
});

beforeEach(() => {
  execute.mockImplementation(async () => [contractRow('clean', scope.org)]);
  getObjectBuffer.mockResolvedValue(Buffer.from('Section 12.3 Notice within 7 days. '.repeat(500)));
});
afterEach(() => {
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  execute.mockReset();
  getObjectBuffer.mockReset();
});

describe('bulwark-extract job', () => {
  it('sizes the run deadline from the chunk count, never below 120 s (#426)', () => {
    expect(extractionCallTimeoutMs(100)).toBe(Math.max(120_000, LLM_CALL_TIMEOUT_MAX_MS + 15_000 + 60_000));
    expect(extractionCallTimeoutMs(100_000)).toBe(20 * (LLM_CALL_TIMEOUT_MAX_MS + 15_000) + 60_000);
  });

  it('starts the run, saves its id on the job, and polls until it ends (#434)', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const { post, calls } = poster({
      [START]: [{ status: 202, body: { data: { status: 'started', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('running'), status('running'), status('succeeded')],
    });
    await expect(processBulwarkExtractJob(job, logger, { post, sleep: noSleep })).resolves.toBeUndefined();
    expect(job.updateData).toHaveBeenCalledWith({ org_id: 'org-1', contract_id: 'c-1', run_id: RUN });
    expect(calls.map((c) => c.path)).toEqual([START, STATUS, STATUS, STATUS]);
    // Every call is short: none waits on the whole extraction (the old call sized its deadline from
    // the chunk count and hit the 300 s headers timeout).
    for (const c of calls) expect(c.timeoutMs ?? 0).toBeLessThanOrEqual(120_000);
    expect(calls[0]?.body.requested_at).toBe(new Date(CREATED).toISOString());
    const msgs = vi.mocked(logger.info).mock.calls.map((c) => String(c[1]));
    expect(msgs.some((m) => m.includes('chunk 2/3'))).toBe(true);
    expect(msgs).toContain('bulwark-extract: done (succeeded)');
  });

  it('#437: a retry polls the saved run and never posts the start again, even when it ended partial', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1', run_id: RUN });
    const { post, calls } = poster({ [STATUS]: [status('partial')] });
    await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
    expect(calls.map((c) => c.path)).toEqual([STATUS]);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('follows a run that is already going instead of starting another', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const { post, calls } = poster({
      [START]: [{ status: 200, body: { data: { status: 'in_progress', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('failed')],
    });
    await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
    expect(calls.map((c) => c.path)).toEqual([START, STATUS]);
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ run_id: RUN }));
  });

  it('ends without polling when the engine skipped or a run already answered this job', async () => {
    for (const s of ['skipped', 'already_ran']) {
      const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
      const { post, calls } = poster({ [START]: [{ status: 200, body: { data: { status: s, run_id: RUN, ...COUNTS } } }] });
      await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
      expect(calls.map((c) => c.path)).toEqual([START]);
      expect(job.updateData).not.toHaveBeenCalled();
    }
  });

  it('ends without error when the run stopped without finishing (bulwark-api went away)', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1', run_id: RUN });
    const { post } = poster({ [STATUS]: [status('running', { live: false })] });
    await expect(processBulwarkExtractJob(job, logger, { post, sleep: noSleep })).resolves.toBeUndefined();
    const warns = vi.mocked(logger.warn).mock.calls.map((c) => String(c[1]));
    expect(warns.some((m) => m.includes('re-drive tick'))).toBe(true);
  });

  it('#436: a 409 (another version is being extracted) waits and then starts this version', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const { post, calls } = poster({
      [START]: [{ status: 409 }, { status: 409 }, { status: 202, body: { data: { status: 'started', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('succeeded')],
    });
    await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
    expect(calls.map((c) => c.path)).toEqual([START, START, START, STATUS]);
    expect(job.data.run_id).toBe(RUN);
  });

  it('#436: a 409 that outlasts the wait is a retryable failure, never success and never unrecoverable', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const { post } = poster({ [START]: Array.from({ length: 500 }, () => ({ status: 409 })) });
    const err = await processBulwarkExtractJob(job, logger, { post, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(job.updateData).not.toHaveBeenCalled();
  });

  const busy = (lastChunk: number, chunkCount = 120, runId = '55555555-5555-4555-8555-555555555555') => ({
    status: 409,
    body: {
      error: {
        code: 'EXTRACTION_BUSY',
        details: [
          { run_id: runId, chunk_count: chunkCount, last_processed_chunk: lastChunk, remaining_chunks: chunkCount - (lastChunk + 1) },
        ],
      },
    },
  });

  it('#451: V1 long, V2 short: the V2 job waits as long as the V1 run keeps making progress, then starts V2', async () => {
    // V2 is a short amendment: its own budget would be a few dozen polls.
    const ownBudget = Math.ceil(extractionCallTimeoutMs(17_500) / 15_000);
    // V1 is a 120-chunk master agreement that advances one chunk every five polls for 400 polls,
    // far past V2's own budget, then releases the claim.
    const answers = Array.from({ length: 400 }, (_, i) => busy(Math.floor(i / 5)));
    expect(answers.length).toBeGreaterThan(ownBudget * 3);
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const { post, calls } = poster({
      [START]: [...answers, { status: 202, body: { data: { status: 'started', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('succeeded')],
    });
    await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
    expect(calls.filter((c) => c.path === START)).toHaveLength(401);
    expect(job.data.run_id).toBe(RUN);
    const waits = vi.mocked(logger.info).mock.calls.map((c) => String(c[1]));
    expect(waits.some((m) => m.includes('chunk(s) left'))).toBe(true);
  });

  it('#451: the wait is sized from the holder: a stalled V1 with little left is given up on sooner than a long one', async () => {
    const stalledFew = poster({ [START]: Array.from({ length: 2000 }, () => busy(118)) }); // 1 chunk left, no progress
    const errFew = await processBulwarkExtractJob(makeJob({ org_id: 'o', contract_id: 'c' }), logger, {
      post: stalledFew.post,
      sleep: noSleep,
    }).catch((e) => e);
    expect(errFew).toBeInstanceOf(Error);
    expect(errFew).not.toBeInstanceOf(UnrecoverableError);
    const fewTries = stalledFew.calls.length;

    const stalledMany = poster({ [START]: Array.from({ length: 4000 }, () => busy(19)) }); // 100 chunks left, no progress
    await processBulwarkExtractJob(makeJob({ org_id: 'o', contract_id: 'c' }), logger, {
      post: stalledMany.post,
      sleep: noSleep,
    }).catch((e) => e);
    expect(stalledMany.calls.length).toBeGreaterThan(fewTries * 10);
  });

  const capacity = { status: 429, body: { error: { code: 'EXTRACTION_CAPACITY', details: [{ active: 4, limit: 4, retry_after_ms: 30_000 }] } } };

  it('#450: a 429 at the extraction cap defers the job (no attempt spent) and is never unrecoverable', async () => {
    const job = Object.assign(makeJob({ org_id: 'org-1', contract_id: 'c-1' }), { moveToDelayed: vi.fn(async () => {}) });
    const { post } = poster({ [START]: [capacity] });
    const before = Date.now();
    const err = await processBulwarkExtractJob(job, logger, { post, sleep: noSleep }, 'lock-token').catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    const [at, token] = job.moveToDelayed.mock.calls[0] as unknown as [number, string];
    expect(token).toBe('lock-token');
    expect(at).toBeGreaterThanOrEqual(before + 30_000); // sized from the 429's retry_after_ms
    expect(job.data.capacity_deferrals).toBe(1);
    expect(job.data.run_id).toBeUndefined();
  });

  it('#464: deferral is bounded by elapsed time, not a count; past the window one attempt is spent and the next waits afresh', async () => {
    // Hundreds of deferrals inside the window still defer (the old lifetime count stopped at 120).
    const inside = Object.assign(
      makeJob({ org_id: 'org-1', contract_id: 'c-1', capacity_deferrals: 500, capacity_since: Date.now() - EXTRACT_CAPACITY_DEFER_WINDOW_MS / 2 }),
      { moveToDelayed: vi.fn(async () => {}) },
    );
    const e1 = await processBulwarkExtractJob(inside, logger, { post: poster({ [START]: [capacity] }).post, sleep: noSleep }, 'lock-token').catch((e) => e);
    expect(e1).toBeInstanceOf(DelayedError);

    const past = Object.assign(
      makeJob({ org_id: 'org-1', contract_id: 'c-1', capacity_deferrals: 3, capacity_since: Date.now() - EXTRACT_CAPACITY_DEFER_WINDOW_MS - 1 }),
      { moveToDelayed: vi.fn(async () => {}) },
    );
    const err = await processBulwarkExtractJob(past, logger, { post: poster({ [START]: [capacity] }).post, sleep: noSleep }, 'lock-token').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DelayedError);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(past.moveToDelayed).not.toHaveBeenCalled();
    // The stretch is cleared, so the next attempt's first 429 defers again instead of burning it.
    expect(past.data.capacity_since).toBeUndefined();
    expect(past.data.capacity_deferrals).toBeUndefined();
    const again = await processBulwarkExtractJob(past, logger, { post: poster({ [START]: [capacity] }).post, sleep: noSleep }, 'lock-token').catch((e) => e);
    expect(again).toBeInstanceOf(DelayedError);
  });

  it('#464: the capacity wait is reset when the run actually starts', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1', capacity_deferrals: 40, capacity_since: Date.now() - 60_000 });
    const { post } = poster({
      [START]: [{ status: 202, body: { data: { status: 'started', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('succeeded')],
    });
    await processBulwarkExtractJob(job, logger, { post, sleep: noSleep });
    expect(job.data).toEqual({ org_id: 'org-1', contract_id: 'c-1', run_id: RUN });
  });

  it('#464: a bulk upload larger than cap x deferral window: every contract starts and no job runs out of attempts', async () => {
    // A discrete-event run of the real job against a bulwark-api stand-in with a per-process cap:
    // CONTRACTS jobs, CAP slots, each run holding its slot RUN_MS. CAP * (window / RUN_MS) = 36 runs
    // fit in one deferral window, far fewer than CONTRACTS, so many jobs outlive their window.
    const CONTRACTS = 60;
    const CAP = 4;
    const RUN_MS = 40 * 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const t0 = Date.parse('2026-11-29T00:00:00Z');
      vi.setSystemTime(t0);
      const runEnds: number[] = [];
      const started = new Set<string>();
      const post = vi.fn(async (path: string, body: Record<string, unknown>) => {
        const now = Date.now();
        if (path === START) {
          for (let i = runEnds.length - 1; i >= 0; i--) if ((runEnds[i] ?? 0) <= now) runEnds.splice(i, 1);
          if (runEnds.length >= CAP) throw new BulwarkHttpError(path, 429, capacity.body);
          runEnds.push(now + RUN_MS);
          started.add(String(body.contract_id));
          return { ok: true, status: 202, data: { data: { status: 'started', run_id: RUN, ...COUNTS } } };
        }
        return { ok: true, status: 200, data: status('succeeded').body };
      });
      type SimJob = ReturnType<typeof makeJob> & { readyAt: number; moveToDelayed: (at: number) => Promise<void>; opts: { attempts: number } };
      const queue: SimJob[] = Array.from({ length: CONTRACTS }, (_, i) => {
        const j = makeJob({ org_id: ORG, contract_id: `c-${i}` }) as SimJob;
        j.readyAt = t0;
        j.opts = { attempts: 5 };
        j.moveToDelayed = async (at: number) => {
          j.readyAt = at;
        };
        return j;
      });
      const failed: string[] = [];
      let spent = 0;
      let steps = 0;
      while (queue.length > 0 && steps++ < 100_000) {
        queue.sort((a, b) => a.readyAt - b.readyAt);
        const job = queue.shift() as SimJob;
        vi.setSystemTime(Math.max(Date.now(), job.readyAt));
        const err = await processBulwarkExtractJob(job, logger, { post, sleep: noSleep }, 'lock').catch((e) => e);
        if (err instanceof DelayedError) {
          queue.push(job);
        } else if (err instanceof Error) {
          spent++;
          job.attemptsMade += 1; // BullMQ spends an attempt and backs off
          if (job.attemptsMade >= job.opts.attempts) failed.push(job.data.contract_id);
          else {
            job.readyAt = Date.now() + 30_000 * 2 ** (job.attemptsMade - 1);
            queue.push(job);
          }
        }
      }
      expect(failed).toEqual([]);
      expect(started.size).toBe(CONTRACTS);
      // It really did outlast a window: the last start is long after the first window closed.
      expect(Date.now() - t0).toBeGreaterThan(EXTRACT_CAPACITY_DEFER_WINDOW_MS);
      // The tail jobs outlived a window and spent one attempt each, then waited afresh; under the
      // old never-reset count every 429 after the first hour burned an attempt and they all failed.
      expect(spent).toBeGreaterThan(0);
      expect(spent).toBeLessThanOrEqual(CONTRACTS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#450: with no lock token, a 429 waits in place and then starts', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1' });
    const slept: number[] = [];
    const { post, calls } = poster({
      [START]: [capacity, { status: 202, body: { data: { status: 'started', run_id: RUN, ...COUNTS } } }],
      [STATUS]: [status('succeeded')],
    });
    await processBulwarkExtractJob(job, logger, {
      post,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(calls.map((c) => c.path)).toEqual([START, START, STATUS]);
    expect(slept[0]).toBe(30_000);
  });

  it('#456: an answer that breaks the shared contract fails loudly, naming the field, instead of polling forever', async () => {
    const badStart = poster({ [START]: [{ status: 200, body: { data: { status: 'finished', run_id: RUN, ...COUNTS } } }] });
    const e1 = await processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, {
      post: badStart.post,
      sleep: noSleep,
    }).catch((e) => e);
    expect(e1).toBeInstanceOf(BulwarkContractError);
    expect(String(e1.message)).toContain('status');

    // A status answer that dropped `live` (the field the re-drive hand-off depends on).
    const { live: _live, ...noLive } = status('running').body.data;
    const badStatus = poster({ [STATUS]: [{ status: 200, body: { data: noLive } }] });
    const e2 = await processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT, run_id: RUN }), logger, {
      post: badStatus.post,
      sleep: noSleep,
    }).catch((e) => e);
    expect(e2).toBeInstanceOf(BulwarkContractError);
    expect(String(e2.message)).toContain('live');
  });

  it('#463: a run interrupted by a bulwark-api shutdown ends the job without error, for the re-drive to restart', async () => {
    const { post } = poster({ [STATUS]: [status('running'), status('interrupted')] });
    await expect(
      processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT, run_id: RUN }), logger, { post, sleep: noSleep }),
    ).resolves.toBeUndefined();
    const warns = vi.mocked(logger.warn).mock.calls.map((c) => String(c[1]));
    expect(warns.some((m) => m.includes('interrupted because bulwark-api was stopping'))).toBe(true);
  });

  it('#452: a parked answer ends the job without polling', async () => {
    const { post, calls } = poster({ [START]: [{ status: 200, body: { data: { status: 'parked', run_id: null, ...COUNTS } } }] });
    await processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep });
    expect(calls.map((c) => c.path)).toEqual([START]);
    const warns = vi.mocked(logger.warn).mock.calls.map((c) => String(c[1]));
    expect(warns.some((m) => m.includes('paused'))).toBe(true);
  });

  it('a 4xx start is not retried (UnrecoverableError); a 5xx still is', async () => {
    const a = poster({ [START]: [{ status: 404 }] });
    await expect(
      processBulwarkExtractJob(makeJob({ org_id: 'o', contract_id: 'c' }), logger, { post: a.post, sleep: noSleep }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    const b = poster({ [START]: [{ status: 503 }] });
    const err = await processBulwarkExtractJob(makeJob({ org_id: 'o', contract_id: 'c' }), logger, {
      post: b.post,
      sleep: noSleep,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });

  it('repeated poll failures throw a retryable error; the retry resumes the same run', async () => {
    const job = makeJob({ org_id: 'org-1', contract_id: 'c-1', run_id: RUN });
    const failures = Array.from({ length: EXTRACT_TRANSIENT_MAX_CONSECUTIVE }, () => new TypeError('fetch failed'));
    const { post } = poster({ [STATUS]: failures });
    const err = await processBulwarkExtractJob(job, logger, { post, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(job.data.run_id).toBe(RUN);
  });

  it('a body over the route limit fails once without posting the start', async () => {
    getObjectBuffer.mockResolvedValue(Buffer.alloc(BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES + 10, 'a'));
    const { post, calls } = poster({ [NOT_STARTED]: [notStartedOk] });
    await expect(
      processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(calls.map((c) => c.path)).toEqual([NOT_STARTED]); // #465: only the report, never the start
  });
});

// #465: a job that ended before it could start left the contract's waiting-version marker in place,
// so the re-drive re-queued it (and the job re-downloaded the document) every five minutes forever.
// Every pre-claim exit now reports why, with the job's creation time, so bulwark-api records the
// reason on the contract and clears the version the job covered.

describe('bulwark-extract job: exits before the start are reported (#465)', () => {
  const expectReported = (calls: Array<{ path: string; body: Record<string, unknown> }>, reason: string) => {
    const report = calls.find((c) => c.path === NOT_STARTED);
    expect(report?.body).toEqual({ org_id: ORG, contract_id: CONTRACT, reason, requested_at: new Date(CREATED).toISOString() });
  };

  it('no stored file: reports no_file and ends the job', async () => {
    execute.mockResolvedValue([{ bin_asset_id: 'a-1', object_key: null, content_type: null }]);
    const { post, calls } = poster({ [NOT_STARTED]: [notStartedOk] });
    await expect(processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep })).resolves.toBeUndefined();
    expect(calls.map((c) => c.path)).toEqual([NOT_STARTED]);
    expectReported(calls, 'no_file');
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  // #493: the document used to be read with no scan check at all.
  it('a version still waiting for its virus scan is never read: retried quietly, nothing reported', async () => {
    execute.mockResolvedValue([contractRow('pending')]);
    const { post, calls } = poster({});
    const e = await processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep }).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(UnrecoverableError);
    expect(calls).toEqual([]);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('an infected or failed scan, or a version with no verdict, is never read: reported not_clean', async () => {
    for (const verdict of ['infected', 'error', null]) {
      getObjectBuffer.mockClear();
      execute.mockResolvedValue([contractRow(verdict)]);
      const { post, calls } = poster({ [NOT_STARTED]: [notStartedOk] });
      await expect(processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep })).resolves.toBeUndefined();
      expectReported(calls, 'not_clean');
      expect(getObjectBuffer).not.toHaveBeenCalled();
    }
  });

  it('skipped (scanning switched off) is read, as Bin itself serves it', async () => {
    execute.mockResolvedValue([contractRow('skipped')]);
    const { post, calls } = poster({ [START]: [{ status: 400 }], [NOT_STARTED]: [notStartedOk] });
    await processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep }).catch(() => undefined);
    expect(getObjectBuffer).toHaveBeenCalledWith('contracts/c-1.txt');
    expect(calls[0]?.path).toBe(START);
  });

  it('a file storage says does not exist: retried quietly, reported unreadable on the last attempt only', async () => {
    getObjectBuffer.mockResolvedValue(null);
    const early = poster({});
    const first = makeJob({ org_id: ORG, contract_id: CONTRACT });
    const e1 = await processBulwarkExtractJob(first, logger, { post: early.post, sleep: noSleep }).catch((e) => e);
    expect(e1).toBeInstanceOf(Error);
    expect(e1).not.toBeInstanceOf(UnrecoverableError); // BullMQ retries: it may be a storage blip
    expect(early.calls).toEqual([]);

    const last = Object.assign(makeJob({ org_id: ORG, contract_id: CONTRACT }), { attemptsMade: 4, opts: { attempts: 5 } });
    const { post, calls } = poster({ [NOT_STARTED]: [notStartedOk] });
    const e2 = await processBulwarkExtractJob(last, logger, { post, sleep: noSleep }).catch((e) => e);
    expect(e2).toBeInstanceOf(Error);
    expect(calls.map((c) => c.path)).toEqual([NOT_STARTED]);
    expectReported(calls, 'unreadable');
  });

  // #469: an outage used to come back as null too, so the last attempt reported the file gone,
  // set a never-extracted contract failed and dropped a waiting version, outside every re-drive.
  it('storage trouble is never reported, not even on the last attempt: BullMQ retries and the re-drives recover', async () => {
    const outage = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:9000'), { code: 'ECONNREFUSED' });
    getObjectBuffer.mockRejectedValue(outage);
    for (const job of [
      makeJob({ org_id: ORG, contract_id: CONTRACT }),
      Object.assign(makeJob({ org_id: ORG, contract_id: CONTRACT }), { attemptsMade: 4, opts: { attempts: 5 } }),
    ]) {
      const { post, calls } = poster({});
      const e = await processBulwarkExtractJob(job, logger, { post, sleep: noSleep }).catch((x) => x);
      expect(e).toBe(outage);
      expect(e).not.toBeInstanceOf(UnrecoverableError);
      expect(calls).toEqual([]); // no not-started report, no start
    }
  });

  it('text over the body limit: reports too_large', async () => {
    getObjectBuffer.mockResolvedValue(Buffer.alloc(BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES + 10, 'a'));
    const { post, calls } = poster({ [NOT_STARTED]: [notStartedOk] });
    await expect(processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expectReported(calls, 'too_large');
  });

  it('a 4xx start: reports rejected; a 404 (the contract is gone) reports nothing', async () => {
    const rejected = poster({ [START]: [{ status: 400 }], [NOT_STARTED]: [notStartedOk] });
    await expect(
      processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post: rejected.post, sleep: noSleep }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(rejected.calls.map((c) => c.path)).toEqual([START, NOT_STARTED]);
    expectReported(rejected.calls, 'rejected');

    const gone = poster({ [START]: [{ status: 404 }] });
    await expect(
      processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post: gone.post, sleep: noSleep }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(gone.calls.map((c) => c.path)).toEqual([START]);
  });

  it('a report that fails does not change how the job ends; it is logged for a later job to repeat', async () => {
    execute.mockResolvedValue([{ bin_asset_id: 'a-1', object_key: null, content_type: null }]);
    const { post } = poster({ [NOT_STARTED]: [{ status: 503 }] });
    await expect(processBulwarkExtractJob(makeJob({ org_id: ORG, contract_id: CONTRACT }), logger, { post, sleep: noSleep })).resolves.toBeUndefined();
    const warns = vi.mocked(logger.warn).mock.calls.map((c) => String(c[1]));
    expect(warns.some((m) => m.includes('could not record why'))).toBe(true);
  });
});
