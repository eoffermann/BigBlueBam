import { describe, expect, it } from 'vitest';
import {
  BIN_SCAN_STATUSES,
  BIN_SERVE_READABLE_STATUSES,
  BIN_SERVE_READ_POLICY,
  BURSAR_BIN_READ_POLICY,
  binReadableScanStatuses,
  binVerdictReadable,
  binVersionReadAction,
  binVersionVerdict,
  emptyBinScanCounts,
  isBinScanStatus,
  isBinVersionReadable,
  type BinVersionScanRow,
} from './bin-version-scan.js';

describe('emptyBinScanCounts / isBinScanStatus (#512)', () => {
  it('has a zero for every status in BIN_SCAN_STATUSES and nothing else', () => {
    const counts = emptyBinScanCounts();
    expect(Object.keys(counts).sort()).toEqual([...BIN_SCAN_STATUSES].sort());
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });

  it('returns a fresh object each call', () => {
    const a = emptyBinScanCounts();
    a.clean = 3;
    expect(emptyBinScanCounts().clean).toBe(0);
  });

  it('recognises exactly the shared statuses', () => {
    for (const s of BIN_SCAN_STATUSES) expect(isBinScanStatus(s)).toBe(true);
    expect(isBinScanStatus('unknown')).toBe(false);
    expect(isBinScanStatus('')).toBe(false);
  });
});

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
const STRICT = { acceptSkipped: false, acceptOverride: false };
const LENIENT = { acceptSkipped: true, acceptOverride: false };
const SERVE = { acceptSkipped: true, acceptOverride: true };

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

  it('a version with no recorded verdict (superseded before 0382) is unknown and never readable', () => {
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

describe('scan override covers exactly one version (#495)', () => {
  const AT = '2026-11-29T10:00:00Z';

  it('an override on v1 lets v1 be read under a policy that honours overrides', () => {
    const v1 = row({ version_id: V1, version_scan_status: 'infected', version_scan_override_at: AT });
    expect(isBinVersionReadable(v1, want(V1), SERVE)).toBe(true);
    expect(isBinVersionReadable(v1, want(V1), BIN_SERVE_READ_POLICY)).toBe(true);
    expect(binVersionReadAction(v1, want(V1), SERVE)).toBe('read');
    // A Date (postgres-js timestamptz) counts too.
    expect(isBinVersionReadable({ ...v1, version_scan_override_at: new Date(AT) }, want(V1), SERVE)).toBe(true);
  });

  it('v2 uploaded after the override (pending or infected) carries none of its own and is not read', () => {
    for (const s of ['pending', 'infected', 'error', null]) {
      const v2 = row({ version_id: V2, version_scan_status: s, version_scan_override_at: null });
      expect(isBinVersionReadable(v2, want(V2), SERVE)).toBe(false);
    }
    expect(binVersionReadAction(row({ version_id: V2, version_scan_status: 'pending' }), want(V2), SERVE)).toBe('wait');
    expect(binVersionReadAction(row({ version_id: V2, version_scan_status: 'infected' }), want(V2), SERVE)).toBe('refuse');
  });

  it('an override read for a different version than the one wanted does not apply', () => {
    // The row is v1's (overridden) but the caller wants v2: not found, never read.
    const v1 = row({ version_id: V1, version_scan_status: 'infected', version_scan_override_at: AT });
    expect(isBinVersionReadable(v1, want(V2), SERVE)).toBe(false);
    expect(isBinVersionReadable({ ...v1, version_asset_id: 'asset-2' }, want(V1), SERVE)).toBe(false);
    expect(isBinVersionReadable({ ...v1, asset_org_id: 'org-b' }, want(V1), SERVE)).toBe(false);
  });

  it('Bursar never honours an override (clean only, spec 5.8)', () => {
    const v1 = row({ version_scan_status: 'infected', version_scan_override_at: AT });
    expect(isBinVersionReadable(v1, want(), BURSAR_BIN_READ_POLICY)).toBe(false);
    expect(binVersionReadAction(v1, want(), BURSAR_BIN_READ_POLICY)).toBe('refuse');
    expect(isBinVersionReadable(v1, want(), LENIENT)).toBe(false);
  });

  it('a caller that does not select the override gets none', () => {
    expect(isBinVersionReadable(row({ version_scan_status: 'infected' }), want(), SERVE)).toBe(false);
    expect(isBinVersionReadable(row({ version_scan_status: 'infected', version_scan_override_at: '' }), want(), SERVE)).toBe(false);
  });
});

describe('binReadableScanStatuses (#497)', () => {
  it('Bin serve reads clean and skipped; Bursar reads clean only', () => {
    expect(BIN_SERVE_READABLE_STATUSES).toEqual(['clean', 'skipped']);
    expect(binReadableScanStatuses(BURSAR_BIN_READ_POLICY)).toEqual(['clean']);
  });

  it('agrees with binVerdictReadable for every status under every policy', () => {
    for (const policy of [STRICT, LENIENT, SERVE, BIN_SERVE_READ_POLICY, BURSAR_BIN_READ_POLICY]) {
      const list = binReadableScanStatuses(policy);
      for (const s of BIN_SCAN_STATUSES) expect(list.includes(s)).toBe(binVerdictReadable(s, policy));
    }
  });
});
