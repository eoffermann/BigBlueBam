/**
 * Whether one exact Bin version may be read (#493). The single check every app that reads Bin
 * bytes from outside bin-api uses: Bursar (attach, and the worker's parse-offer / derive-scope
 * reads of the PINNED version), Bastion (evidence and questionnaire copies), Bulwark and Burn
 * (contract and SOW extraction of the current version), and Bay's guest media path.
 *
 * The AV verdict belongs to bytes, not to an asset. bin_assets.scan_status describes the asset's
 * CURRENT version only (bin-av-scan writes it with a compare-and-set on current_version_id, #484),
 * so a caller that pinned an older version and read the asset-level status was trusting the
 * newer bytes' verdict for the older bytes: an unscanned or infected old version read as clean,
 * or a clean one refused because the new upload was still pending.
 *
 * Migration 0381 gives every version its own bin_asset_versions.scan_status. A trigger on
 * bin_assets copies the asset's verdict onto its current version whenever the verdict or the
 * current version changes, so the verdict the scanner writes (in the same statement) lands on
 * exactly the version it scanned and stays with that version after the asset moves on. NULL on
 * a version means no verdict was ever recorded for it (it was superseded before 0381); that is
 * never readable.
 *
 * Callers select the version's own row (never only the asset's) and pass it here:
 *
 *   SELECT a.id AS asset_id, a.org_id AS asset_org_id,
 *          v.id AS version_id, v.asset_id AS version_asset_id, v.scan_status AS version_scan_status
 *     FROM bin_assets a LEFT JOIN bin_asset_versions v ON v.id = <the version to read>
 *
 * Pure (no node imports), so it is safe in the browser-facing barrel.
 */

/** bin_assets.scan_status / bin_asset_versions.scan_status values (the 0205 / 0381 CHECKs). */
export const BIN_SCAN_STATUSES = ['pending', 'clean', 'infected', 'error', 'skipped'] as const;
export type BinScanStatus = (typeof BIN_SCAN_STATUSES)[number];

/** The rows a version read is judged on. Any field may be null (a LEFT JOIN that found nothing). */
export interface BinVersionScanRow {
  asset_id: string | null;
  asset_org_id: string | null;
  version_id: string | null;
  version_asset_id: string | null;
  /** bin_asset_versions.scan_status: the verdict for THESE bytes. */
  version_scan_status: string | null;
}

/** The version a caller wants to read, in the org it acts for. */
export interface BinVersionWanted {
  orgId: string;
  assetId: string;
  versionId: string;
}

/**
 * The verdict that applies to the wanted version's bytes:
 * - `not_found`: the asset or version is missing, in another org, or the version is not the asset's;
 * - `unknown`: the version has no recorded verdict (superseded before verdicts were kept per version);
 * - otherwise the version's own scan status.
 */
export type BinVersionVerdict = BinScanStatus | 'not_found' | 'unknown';

function isScanStatus(s: string): s is BinScanStatus {
  return (BIN_SCAN_STATUSES as readonly string[]).includes(s);
}

export function binVersionVerdict(row: BinVersionScanRow | null | undefined, want: BinVersionWanted): BinVersionVerdict {
  if (!row || !want.versionId) return 'not_found';
  if (row.asset_id !== want.assetId || row.asset_org_id !== want.orgId) return 'not_found';
  if (row.version_id !== want.versionId || row.version_asset_id !== want.assetId) return 'not_found';
  const s = row.version_scan_status;
  if (s === null || s === undefined || s === '') return 'unknown';
  return isScanStatus(s) ? s : 'unknown';
}

export interface BinReadPolicy {
  /**
   * Whether `skipped` (scanning switched off for the deployment, so the bytes were never
   * inspected) may be read. Bin's own serving gate accepts it; Bursar's spec 5.8 does not.
   */
  acceptSkipped: boolean;
}

/** Bursar spec 5.8: only `clean` bytes are read (attach and the worker's pinned reads). */
export const BURSAR_BIN_READ_POLICY: BinReadPolicy = Object.freeze({ acceptSkipped: false });

/**
 * Bin's own serving rule (§9.3): `clean`, or `skipped` when the deployment switched scanning off.
 * Bulwark and Burn extraction and Bay's guest media read under it, so turning the scanner off does
 * not stop them, and nothing pending, infected or failed is ever read.
 */
export const BIN_SERVE_READ_POLICY: BinReadPolicy = Object.freeze({ acceptSkipped: true });

/** Whether a verdict lets the bytes be read: `clean` always, `skipped` only when the policy says so. */
export function binVerdictReadable(verdict: string | null | undefined, policy: BinReadPolicy): boolean {
  if (verdict === 'clean') return true;
  return verdict === 'skipped' && policy.acceptSkipped;
}

/** The one "may this Bin version be read" check: the version's own verdict under the caller's policy. */
export function isBinVersionReadable(
  row: BinVersionScanRow | null | undefined,
  want: BinVersionWanted,
  policy: BinReadPolicy,
): boolean {
  return binVerdictReadable(binVersionVerdict(row, want), policy);
}

/**
 * What a background reader does with a version it may not read yet: `wait` while the scan is still
 * to come (pending), `refuse` for a verdict that will not change by waiting (infected, error,
 * unknown, not found, or skipped under a policy that refuses it).
 */
export function binVersionReadAction(
  row: BinVersionScanRow | null | undefined,
  want: BinVersionWanted,
  policy: BinReadPolicy,
): 'read' | 'wait' | 'refuse' {
  const verdict = binVersionVerdict(row, want);
  if (binVerdictReadable(verdict, policy)) return 'read';
  return verdict === 'pending' ? 'wait' : 'refuse';
}
