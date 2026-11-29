import { describe, expect, it } from 'vitest';
import {
  binVerdictReadable,
  binVersionReadAction,
  binVersionVerdict,
  isBinVersionReadable,
  type BinVersionScanRow,
} from './bin-version-scan.js';

const ORG = 'org-a';
const ASSET = 'asset-1';
const V1 = 'version-1';
const V2 = 'version-2';

function row(over: Partial<BinVersionScanRow> = {}): BinVersionScanRow {
  return {
    asset_id: ASSET,
    asset_org_id: ORG,
    version_id: V1,
    version_asset_id: ASSET,
    version_scan_status: 'clean',
    ...over,
  };
}

const want = (versionId = V1) => ({ orgId: ORG, assetId: ASSET, versionId });
const STRICT = { acceptSkipped: false };
const LENIENT = { acceptSkipped: true };

describe('binVersionVerdict (#493)', () => {
  it('answers the version row verdict, never anything asset-level', () => {
    expect(binVersionVerdict(row(), want())).toBe('clean');
    expect(binVersionVerdict(row({ version_scan_status: 'infected' }), want())).toBe('infected');
    expect(binVersionVerdict(row({ version_scan_status: 'pending' }), want())).toBe('pending');
  });

  it('the asset moved on to a newer version: the pinned version keeps its own verdict', () => {
    // v1 was scanned clean; v2 was uploaded after and is still pending. Reading v1 reads v1's verdict.
    expect(isBinVersionReadable(row({ version_id: V1, version_scan_status: 'clean' }), want(V1), STRICT)).toBe(true);
    // v1 was never scanned (v2 replaced it first) and v2 is clean: v1 is NOT readable.
    expect(isBinVersionReadable(row({ version_id: V1, version_scan_status: 'pending' }), want(V1), STRICT)).toBe(false);
    // v1 was infected; v2 is clean: v1 stays refused.
    expect(isBinVersionReadable(row({ version_id: V1, version_scan_status: 'infected' }), want(V1), STRICT)).toBe(false);
  });

  it('a version with no recorded verdict (superseded before 0381) is unknown and never readable', () => {
    expect(binVersionVerdict(row({ version_scan_status: null }), want())).toBe('unknown');
    expect(binVersionVerdict(row({ version_scan_status: 'something-new' }), want())).toBe('unknown');
    expect(isBinVersionReadable(row({ version_scan_status: null }), want(), LENIENT)).toBe(false);
  });

  it('not_found: missing rows, another org, another asset, or a version that is not the wanted one', () => {
    expect(binVersionVerdict(null, want())).toBe('not_found');
    expect(binVersionVerdict(row({ asset_org_id: 'org-b' }), want())).toBe('not_found');
    expect(binVersionVerdict(row({ asset_id: 'asset-2' }), want())).toBe('not_found');
    expect(binVersionVerdict(row({ version_asset_id: 'asset-2' }), want())).toBe('not_found');
    expect(binVersionVerdict(row({ version_id: V2 }), want(V1))).toBe('not_found');
    expect(binVersionVerdict(row({ version_id: null }), want(V1))).toBe('not_found');
    expect(binVersionVerdict(row(), { ...want(), versionId: '' })).toBe('not_found');
  });

  it('skipped is readable only under a policy that accepts unscanned bytes', () => {
    expect(binVerdictReadable('skipped', STRICT)).toBe(false);
    expect(binVerdictReadable('skipped', LENIENT)).toBe(true);
    expect(binVerdictReadable('clean', STRICT)).toBe(true);
    for (const v of ['pending', 'infected', 'error', 'unknown', 'not_found', null, undefined]) {
      expect(binVerdictReadable(v, LENIENT)).toBe(false);
    }
  });

  it('binVersionReadAction: read, wait for a pending scan, refuse everything that waiting cannot change', () => {
    expect(binVersionReadAction(row(), want(), STRICT)).toBe('read');
    expect(binVersionReadAction(row({ version_scan_status: 'pending' }), want(), STRICT)).toBe('wait');
    expect(binVersionReadAction(row({ version_scan_status: 'infected' }), want(), STRICT)).toBe('refuse');
    expect(binVersionReadAction(row({ version_scan_status: 'error' }), want(), STRICT)).toBe('refuse');
    expect(binVersionReadAction(row({ version_scan_status: null }), want(), STRICT)).toBe('refuse');
    expect(binVersionReadAction(row({ version_scan_status: 'skipped' }), want(), STRICT)).toBe('refuse');
    expect(binVersionReadAction(row({ version_scan_status: 'skipped' }), want(), LENIENT)).toBe('read');
    expect(binVersionReadAction(null, want(), LENIENT)).toBe('refuse');
  });
});
