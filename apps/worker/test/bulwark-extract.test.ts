import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { UnrecoverableError } from 'bullmq';
import { BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES, LLM_CALL_TIMEOUT_MAX_MS } from '@bigbluebam/shared';

// #426: the bulwark-extract job used a fixed 120 s deadline (a long contract always overran it,
// and the engine kept running while BullMQ retried), retried a 4xx five times, and posted bodies
// the route could never accept. Now: the deadline is sized from the chunk count, an in_progress
// answer (the engine's claim) completes the job without starting anything, and a 4xx or an
// oversized body fails once.

const execute = vi.fn();
const getObjectBuffer = vi.fn();
vi.mock('../src/utils/db.js', () => ({ getDb: () => ({ execute }) }));
vi.mock('../src/utils/storage.js', () => ({ getObjectBuffer: (k: string) => getObjectBuffer(k) }));

const { processBulwarkExtractJob, extractionCallTimeoutMs } = await import('../src/jobs/bulwark-extract.job.js');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = { id: 'j1', attemptsMade: 1, data: { org_id: 'org-1', contract_id: 'c-1' } } as never;

function answer(status: number, body: unknown) {
  return vi.fn(async () => ({ ok: status < 300, status, json: async () => body }));
}

beforeEach(() => {
  vi.stubEnv('INTERNAL_SERVICE_SECRET', 's'.repeat(32));
  execute.mockResolvedValue([{ bin_asset_id: 'a-1', object_key: 'contracts/c-1.txt', content_type: 'text/plain' }]);
  getObjectBuffer.mockResolvedValue(Buffer.from('Section 12.3 Notice within 7 days. '.repeat(500)));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(logger.info).mockClear();
  execute.mockReset();
  getObjectBuffer.mockReset();
});

describe('bulwark-extract job (#426)', () => {
  it('sizes the call deadline from the chunk count, never below 120 s', () => {
    expect(extractionCallTimeoutMs(100)).toBe(Math.max(120_000, LLM_CALL_TIMEOUT_MAX_MS + 15_000 + 60_000));
    // ~100k chars is 20 chunks: far beyond the old fixed 120 s.
    expect(extractionCallTimeoutMs(100_000)).toBe(20 * (LLM_CALL_TIMEOUT_MAX_MS + 15_000) + 60_000);
  });

  it('an in_progress answer completes the job without error and says so', async () => {
    const f = answer(200, { data: { status: 'in_progress', obligations_extracted: 0 } });
    vi.stubGlobal('fetch', f);
    await expect(processBulwarkExtractJob(job, logger)).resolves.toBeUndefined();
    expect(f).toHaveBeenCalledTimes(1);
    const msgs = vi.mocked(logger.info).mock.calls.map((c) => c[1]);
    expect(msgs).toContain('bulwark-extract: an extraction of this contract is already running; nothing started');
  });

  it('a 4xx is not retried (UnrecoverableError); a 5xx still is', async () => {
    vi.stubGlobal('fetch', answer(404, { error: { code: 'NOT_FOUND' } }));
    await expect(processBulwarkExtractJob(job, logger)).rejects.toBeInstanceOf(UnrecoverableError);
    vi.stubGlobal('fetch', answer(503, {}));
    const err = await processBulwarkExtractJob(job, logger).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });

  it('a body over the route limit fails once without calling bulwark-api', async () => {
    getObjectBuffer.mockResolvedValue(Buffer.alloc(BULWARK_RUN_EXTRACTION_BODY_LIMIT_BYTES + 10, 'a'));
    const f = answer(200, {});
    vi.stubGlobal('fetch', f);
    await expect(processBulwarkExtractJob(job, logger)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(f).not.toHaveBeenCalled();
  });
});
