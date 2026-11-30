import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';

// #493: the Bursar worker jobs pin a Bin version and used to check the ASSET's scan_status, which
// describes the asset's current version. Once the asset moved on to a newer upload, that verdict was
// about other bytes: an unscanned or infected pinned version read as clean, and a clean pinned one
// was refused while the newer upload was still pending. Each job now judges the pinned version by
// its own verdict (bin_asset_versions.scan_status). Burn reads the current version and is gated on
// it the same way (it used to have no scan check at all).

const execute = vi.fn();
const getObjectBuffer = vi.fn();
const postBursar = vi.fn();
const postBurn = vi.fn();
vi.mock('../src/utils/org-scope.js', async () =>
  (await import('./fixtures/org-scope-passthrough.js')).orgScopePassthrough());
vi.mock('../src/utils/db.js', () => ({ getDb: () => ({ execute }) }));
vi.mock('../src/utils/document-read.js', async () => ({
  readBinDocument: (await import('./fixtures/document-read-over-buffer.js')).readBinDocumentOver((k) => getObjectBuffer(k)),
}));
vi.mock('../src/jobs/bursar-shared.js', () => ({ postBursar: (...a: unknown[]) => postBursar(...a) }));
vi.mock('../src/jobs/burn-shared.js', () => ({ postBurn: (...a: unknown[]) => postBurn(...a) }));

const { processBursarParseOfferJob } = await import('../src/jobs/bursar-parse-offer.job.js');
const { processBursarDeriveScopeJob } = await import('../src/jobs/bursar-derive-scope.job.js');
const { processBurnExtractDeliverablesJob } = await import('../src/jobs/burn-extract-deliverables.job.js');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const ORG = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const V1 = '33333333-3333-4333-8333-333333333333';
const OFFER = '44444444-4444-4444-8444-444444444444';
const REQUEST = '55555555-5555-4555-8555-555555555555';
const ENGAGEMENT = '66666666-6666-4666-8666-666666666666';
const RUN = '77777777-7777-4777-8777-777777777777';

const asJob = <T>(data: T) => ({ id: 'j1', attemptsMade: 0, data }) as never;

/**
 * The row the jobs read for the PINNED version V1. The asset itself has moved on to a newer
 * version; whatever the asset-level verdict is, only V1's own verdict may decide the read.
 */
function pinnedRow(v1Verdict: string | null) {
  return {
    request_id: REQUEST,
    source_format: 'txt',
    bin_asset_id: ASSET,
    bin_asset_version_id: V1,
    object_key: `${ORG}/bin/${ASSET}/${V1}/offer.txt`,
    content_type: 'text/plain',
    asset_id: ASSET,
    asset_org_id: ORG,
    version_id: V1,
    version_asset_id: ASSET,
    version_scan_status: v1Verdict,
    // What the jobs used to read: the asset-level verdict, here describing the NEWER version.
    scan_status: v1Verdict === 'clean' ? 'pending' : 'clean',
  };
}

beforeEach(() => {
  getObjectBuffer.mockResolvedValue(Buffer.from('Lumber 2x4, 400 units, delivered to the lagoon.'));
  postBursar.mockResolvedValue({ ok: true, status: 200, data: { data: { status: 'done', done: true } } });
  postBurn.mockResolvedValue({ ok: true, status: 200, data: { data: { status: 'started' } } });
});
afterEach(() => {
  execute.mockReset();
  getObjectBuffer.mockReset();
  postBursar.mockReset();
  postBurn.mockReset();
  vi.mocked(logger.warn).mockClear();
});

const warned = (re: RegExp) => vi.mocked(logger.warn).mock.calls.some((c) => re.test(String(c[1])));

describe('bursar-parse-offer reads the pinned version only on its own verdict (#493)', () => {
  it('the asset moved on and the new upload is clean, but the pinned version was never scanned: not read', async () => {
    execute.mockResolvedValue([pinnedRow('pending')]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    expect(getObjectBuffer).not.toHaveBeenCalled();
    expect(postBursar).not.toHaveBeenCalled();
    expect(warned(/re-assertion failed/)).toBe(true);
  });

  it('the pinned version was infected, the newer one is clean: not read', async () => {
    execute.mockResolvedValue([pinnedRow('infected')]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('a pinned version with no recorded verdict (superseded before 0382) is not read', async () => {
    execute.mockResolvedValue([pinnedRow(null)]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('the pinned version is clean while the newer upload is still pending: the pinned bytes are read', async () => {
    execute.mockResolvedValue([pinnedRow('clean')]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    expect(getObjectBuffer).toHaveBeenCalledWith(`${ORG}/bin/${ASSET}/${V1}/offer.txt`);
    expect(postBursar).toHaveBeenCalledWith('/v1/internal/parse-offer', expect.objectContaining({ offer_id: OFFER }));
  });

  it('a pinned version of another asset, or an asset of another org, is not read', async () => {
    execute.mockResolvedValue([{ ...pinnedRow('clean'), version_asset_id: '88888888-8888-4888-8888-888888888888' }]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    execute.mockResolvedValue([{ ...pinnedRow('clean'), asset_org_id: '99999999-9999-4999-8999-999999999999' }]);
    await processBursarParseOfferJob(asJob({ organization_id: ORG, offer_id: OFFER }), logger);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });
});

describe('bursar-derive-scope reads the pinned version only on its own verdict (#493)', () => {
  const job = () => asJob({ organization_id: ORG, request_id: REQUEST, run_id: RUN });

  it('never-scanned pinned version, clean newer upload: not read', async () => {
    execute.mockResolvedValue([pinnedRow('pending')]);
    await processBursarDeriveScopeJob(job(), logger);
    expect(getObjectBuffer).not.toHaveBeenCalled();
    expect(postBursar).not.toHaveBeenCalled();
  });

  it('clean pinned version, pending newer upload: the pinned bytes are read', async () => {
    execute.mockResolvedValue([pinnedRow('clean')]);
    await processBursarDeriveScopeJob(job(), logger);
    expect(getObjectBuffer).toHaveBeenCalledWith(`${ORG}/bin/${ASSET}/${V1}/offer.txt`);
  });
});

describe('burn-extract-deliverables reads the current version only once it passed the scan (#493)', () => {
  const job = () => asJob({ organization_id: ORG, engagement_id: ENGAGEMENT });
  const engagementRow = (verdict: string | null) => ({ ...pinnedRow(verdict), bin_asset_id: ASSET });

  it('a pending scan is retried and nothing is read', async () => {
    execute.mockResolvedValue([engagementRow('pending')]);
    await expect(processBurnExtractDeliverablesJob(job(), logger)).rejects.toThrow(/waiting for its virus scan/);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('an infected or failed scan is never read', async () => {
    for (const v of ['infected', 'error']) {
      execute.mockResolvedValue([engagementRow(v)]);
      await processBurnExtractDeliverablesJob(job(), logger);
    }
    expect(getObjectBuffer).not.toHaveBeenCalled();
    expect(postBurn).not.toHaveBeenCalled();
  });

  it('clean or skipped (scanning off) is read', async () => {
    for (const v of ['clean', 'skipped']) {
      execute.mockResolvedValue([engagementRow(v)]);
      await processBurnExtractDeliverablesJob(job(), logger);
    }
    expect(getObjectBuffer).toHaveBeenCalledTimes(2);
  });
});
