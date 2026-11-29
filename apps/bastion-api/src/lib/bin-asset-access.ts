// Bin asset access for manual evidence and questionnaire files (spec 3.3), modeled on Bursar's
// four-check gate (apps/bursar-api/src/lib/bin-asset-access.ts):
//
//   1. the asset exists;
//   2. it belongs to the acting org (defence in depth; bin_assets has no RLS);
//   3. can_access('bin.asset', asker, asset) through the shared visibility client (fail-closed);
//   4. it has a materialized current version to pin.
//
// Any refusal is a 404 ("We could not find that file in Bin"), so existence is not confirmable.
// The scan state is the PINNED version's own verdict (bin_asset_versions.scan_status, judged by the
// shared binVersionVerdict, #493), never the asset-level one. Unlike Bursar, scan state is NOT a
// refusal here: Bastion maps it (spec 3.3 table) to copy now,
// wait, or block, and the caller records the outcome on the manual-evidence row.
//
// Three steps, so no can_access wait ever holds a transaction open (#293, #441, #446):
//
//   readBinAssetForEvidence   inside a transaction: checks 1, 2 and 4 (local rows only);
//   confirmBinAssetVisible    after it commits: check 3 (the network hop). A can_access that did
//                             not answer (timeout, transport error) is a 503, never a 404 and
//                             never a pass: nothing is written on an unconfirmed verdict (#438);
//   assertBinAssetUnchanged   inside the write transaction: the asset still is what was read and
//                             checked (same org, same current version, same scan state), else 409.
//
// The transaction-bound lookups (BinLookups) deliberately carry no canAccess, so a caller cannot
// reach the resolver through them with a transaction open.
//
// Pure and dependency-injected: no env, no db, so the refusal cases are unit-testable.

import { BASTION_BIN_SCAN_OUTCOME, binVersionVerdict, type BastionBinScanStatus } from '@bigbluebam/shared';
import { ConflictError, NotFoundError, UnavailableError } from './errors.js';

export interface BinAssetRow {
  id: string;
  org_id: string;
  scan_status: string;
  current_version_id: string | null;
}

export interface BinVersionRow {
  id: string;
  asset_id: string;
  object_key: string;
  size: number;
  content_type: string;
  /** The AV verdict for THESE bytes (bin_asset_versions.scan_status, #493); null = none recorded. */
  scan_status: string | null;
}

/**
 * The scan decision for the version being pinned or copied, from that version's OWN verdict via the
 * shared isBinVersionReadable rules (#493), never the asset's: the asset-level scan_status
 * describes whichever version is current now. A version with no recorded verdict waits.
 */
function versionDecision(asset: BinAssetRow, version: BinVersionRow): ScanDecision {
  const verdict = binVersionVerdict(
    {
      asset_id: asset.id,
      asset_org_id: asset.org_id,
      version_id: version.id,
      version_asset_id: version.asset_id,
      version_scan_status: version.scan_status,
    },
    { orgId: asset.org_id, assetId: asset.id, versionId: version.id },
  );
  return scanDecision(verdict);
}

/** Bin rows read through a transaction. No canAccess here, on purpose (#446). */
export interface BinLookups {
  /** bin_assets by id with NO org predicate (the org check below must see a foreign row). */
  loadAsset(assetId: string): Promise<BinAssetRow | null>;
  loadVersion(versionId: string): Promise<BinVersionRow | null>;
}

/**
 * can_access through the platform resolver, fail-closed. onDegraded hears when the false it
 * returns is not a real answer (timeout, transport error, no secret), as ReaderCanAccess (#438).
 */
export type BinCanAccess = (askerUserId: string, entityType: string, entityId: string, onDegraded?: () => void) => Promise<boolean>;

export type ScanDecision =
  | { action: 'copy'; scan_label: 'clean' | 'not_scanned' }
  | { action: 'wait' }
  | { action: 'block'; blocked_reason: 'infected' | 'scan_failed' };

/** The spec 3.3 scan-state table. An unknown status waits (it never copies unscanned bytes). */
export function scanDecision(scanStatus: string): ScanDecision {
  const row = (BASTION_BIN_SCAN_OUTCOME as Record<string, (typeof BASTION_BIN_SCAN_OUTCOME)[BastionBinScanStatus]>)[scanStatus];
  if (!row) return { action: 'wait' };
  if (row.action === 'copy') return { action: 'copy', scan_label: row.scan_label };
  if (row.action === 'block') return { action: 'block', blocked_reason: row.blocked_reason };
  return { action: 'wait' };
}

const NOT_FOUND = 'We could not find that file in Bin. Upload it to Bin first, then attach it here.';
const UNCONFIRMED = 'Bastion could not confirm you may see that file in Bin right now. Try again in a minute.';
const CHANGED = 'That file changed in Bin while Bastion was checking it. Try again to use the current version.';

/** What the read step found: the asset, the version to PIN, and the scan decision. */
export interface BinAssetRead {
  asset: BinAssetRow;
  version: BinVersionRow;
  decision: ScanDecision;
}

/**
 * Step 1, inside a transaction: the local checks (exists, this org, a current version). No
 * network call. The org refusal runs here, before can_access, so no cross-tenant pair is ever
 * sent to the resolver.
 */
export async function readBinAssetForEvidence(lookups: BinLookups, orgId: string, assetId: string): Promise<BinAssetRead> {
  const asset = await lookups.loadAsset(assetId);
  if (!asset) throw new NotFoundError(NOT_FOUND);
  if (asset.org_id !== orgId) throw new NotFoundError(NOT_FOUND);
  if (!asset.current_version_id) throw new NotFoundError(NOT_FOUND);
  const version = await lookups.loadVersion(asset.current_version_id);
  if (!version || version.asset_id !== asset.id) throw new NotFoundError(NOT_FOUND);
  return { asset, version, decision: versionDecision(asset, version) };
}

/**
 * Step 2, with NO transaction open (#293, #446): can_access('bin.asset'). A refusal is the same
 * 404 as a missing file. A check that did not answer (it reported itself degraded, or threw) is a
 * 503 BIN_ACCESS_UNCONFIRMED: the caller writes nothing, and the user can simply try again (#438).
 */
export async function confirmBinAssetVisible(canAccess: BinCanAccess, actingUserId: string, assetId: string): Promise<void> {
  let degraded = false;
  let allowed = false;
  try {
    allowed = await canAccess(actingUserId, 'bin.asset', assetId, () => {
      degraded = true;
    });
  } catch {
    degraded = true;
  }
  if (allowed && !degraded) return;
  if (degraded) throw new UnavailableError(UNCONFIRMED, 'BIN_ACCESS_UNCONFIRMED');
  throw new NotFoundError(NOT_FOUND);
}

/**
 * Step 3, inside the write transaction: the asset is still the one that was read and checked.
 * A different org, a new current version, a changed scan state or a deleted asset is a 409
 * BIN_ASSET_CHANGED; nothing is written and the user retries against the current file.
 */
export async function assertBinAssetUnchanged(lookups: BinLookups, orgId: string, read: BinAssetRead): Promise<void> {
  const now = await lookups.loadAsset(read.asset.id);
  if (
    !now ||
    now.org_id !== orgId ||
    now.current_version_id !== read.asset.current_version_id ||
    now.scan_status !== read.asset.scan_status
  ) {
    throw new ConflictError(CHANGED, 'BIN_ASSET_CHANGED');
  }
}

/**
 * The retry-time re-check for a `pending_scan` item (the evidence-ingest engine). The pinned
 * version stays authoritative: if Bin has moved on to a newer version before the pinned one was
 * copied, the item is blocked `changed_before_scan` (spec 3.3), never silently re-pinned.
 */
export async function recheckPinnedAsset(
  deps: BinLookups,
  orgId: string,
  assetId: string,
  pinnedVersionId: string,
): Promise<
  | { kind: 'gone' }
  | { kind: 'changed' }
  | { kind: 'decided'; version: BinVersionRow; decision: ScanDecision }
> {
  const asset = await deps.loadAsset(assetId);
  if (!asset || asset.org_id !== orgId) return { kind: 'gone' };
  if (asset.current_version_id !== pinnedVersionId) return { kind: 'changed' };
  const version = await deps.loadVersion(pinnedVersionId);
  if (!version || version.asset_id !== asset.id) return { kind: 'gone' };
  return { kind: 'decided', version, decision: versionDecision(asset, version) };
}
