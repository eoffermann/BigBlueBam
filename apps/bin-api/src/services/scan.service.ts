import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { env } from '../env.js';
import { NotFoundError } from './folder.service.js';
import { ConflictError } from './asset.service.js';

// ---------------------------------------------------------------------------
// AV scan policy + progress (Bin master §9.3, this slice).
//
// Serving is gated on scan_status; a per-org "allow work before the scan
// completes" policy plus a persistent per-file override loosen that gate.
// Both the serving gate (asset.service) and the /scan endpoints resolve the
// effective policy through here so precedence is defined in exactly one place.
//
//   allow_unscanned_access precedence:
//     org override (organizations.settings.av.allow_unscanned_access)
//       -> platform default (system_settings['av.allow_unscanned_access'])
//         -> env BIN_ALLOW_UNSCANNED_ACCESS (default false)
//
// The org override may be null (not set) to fall through to the platform layer.
// ---------------------------------------------------------------------------

/** Coerce a JSONB-stored setting value into a boolean. The system_settings
 *  value column holds already-parsed JSON (postgres-js), so a boolean arrives
 *  as a JS boolean; we still tolerate the "true"/"false" string forms. */
function asBool(raw: unknown): boolean | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  }
  return null;
}

function rowsOf<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] })?.rows ?? [])) as T[];
}

async function readSystemSetting(key: string): Promise<unknown> {
  const raw = await db.execute(sql`SELECT value FROM system_settings WHERE key = ${key} LIMIT 1`);
  const list = rowsOf<{ value: unknown }>(raw);
  return list[0]?.value ?? null;
}

async function readOrgAvOverride(orgId: string): Promise<boolean | null> {
  const raw = await db.execute(
    sql`SELECT settings -> 'av' -> 'allow_unscanned_access' AS v FROM organizations WHERE id = ${orgId} LIMIT 1`,
  );
  const list = rowsOf<{ v: unknown }>(raw);
  return asBool(list[0]?.v);
}

export interface EffectiveScanPolicy {
  /** The resolved effective value used by the serving gate. */
  allow_unscanned_access: boolean;
  /** Configured scan mode (display only): off | eicar | clamav. */
  scan_mode: string;
  /** The org's own override, or null when it falls through to the platform. */
  org_override: boolean | null;
}

/** Resolve the effective allow-unscanned policy + scan mode for an org. */
export async function resolveScanPolicy(orgId: string): Promise<EffectiveScanPolicy> {
  const [orgOverride, platformRaw, modeRaw] = await Promise.all([
    readOrgAvOverride(orgId),
    readSystemSetting('av.allow_unscanned_access'),
    readSystemSetting('av.scan_mode'),
  ]);
  const platform = asBool(platformRaw);
  const effective = orgOverride ?? platform ?? env.BIN_ALLOW_UNSCANNED_ACCESS;
  const scanMode = typeof modeRaw === 'string' && modeRaw ? modeRaw : 'eicar';
  return { allow_unscanned_access: effective, scan_mode: scanMode, org_override: orgOverride };
}

/** Set (or clear, with null) the org's allow-unscanned override. */
export async function setOrgScanPolicy(orgId: string, value: boolean | null): Promise<void> {
  if (value === null) {
    // Remove the key so the org falls back to the platform default.
    await db.execute(
      sql`UPDATE organizations SET settings = (settings #- '{av,allow_unscanned_access}') WHERE id = ${orgId}`,
    );
    return;
  }
  await db.execute(
    sql`UPDATE organizations
        SET settings = jsonb_set(
          jsonb_set(COALESCE(settings, '{}'::jsonb), '{av}', COALESCE(settings -> 'av', '{}'::jsonb), true),
          '{av,allow_unscanned_access}', to_jsonb(${value}::boolean), true)
        WHERE id = ${orgId}`,
  );
}

export interface ScanOverview {
  counts: { pending: number; clean: number; infected: number; error: number; skipped: number };
  scan_mode: string;
  allow_unscanned_access: boolean;
  oldest_pending_age_sec: number | null;
  recent_errors: { id: string; name: string; updated_at: string | null }[];
  can_override: boolean;
}

/** Org-scoped scan progress: counts by status, oldest pending age, recent
 *  errored files, and the effective policy + caller override capability. */
export async function getScanOverview(
  orgId: string,
  canOverride: boolean,
): Promise<ScanOverview> {
  const policy = await resolveScanPolicy(orgId);

  const countsRaw = await db.execute(sql`
    SELECT scan_status, COUNT(*)::int AS n
    FROM bin_assets
    WHERE org_id = ${orgId} AND archived_at IS NULL
    GROUP BY scan_status
  `);
  const counts = { pending: 0, clean: 0, infected: 0, error: 0, skipped: 0 };
  for (const r of rowsOf<{ scan_status: string; n: number }>(countsRaw)) {
    if (r.scan_status in counts) counts[r.scan_status as keyof typeof counts] = Number(r.n);
  }

  const oldestRaw = await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM (now() - MIN(created_at)))::int AS age
    FROM bin_assets
    WHERE org_id = ${orgId} AND archived_at IS NULL
      AND scan_status = 'pending' AND object_key <> ''
  `);
  const oldest = rowsOf<{ age: number | null }>(oldestRaw)[0]?.age ?? null;

  const errorsRaw = await db.execute(sql`
    SELECT id, name, created_at
    FROM bin_assets
    WHERE org_id = ${orgId} AND archived_at IS NULL AND scan_status = 'error'
    ORDER BY created_at DESC
    LIMIT 10
  `);
  const recent_errors = rowsOf<{ id: string; name: string; created_at: string | null }>(errorsRaw).map(
    (r) => ({ id: r.id, name: r.name, updated_at: r.created_at }),
  );

  return {
    counts,
    scan_mode: policy.scan_mode,
    allow_unscanned_access: policy.allow_unscanned_access,
    oldest_pending_age_sec: oldest === null ? null : Number(oldest),
    recent_errors,
    can_override: canOverride,
  };
}

export interface ScanOverrideOpts {
  /** The version the admin looked at. When given and it is no longer current, nothing changes. */
  versionId?: string | null;
  /** The real user behind an impersonated session, for the audit record. */
  impersonatorId?: string | null;
}

/** Set or clear the scan override (false-positive clear) on the asset's CURRENT version (#495).
 *
 *  An override covers exactly one version's bytes: it is written to bin_asset_versions, and a later
 *  upload starts with none, so an override granted for a benign file can never be carried onto
 *  whatever is uploaded next. The asset row is locked first, so a concurrent upload either lands
 *  before (and this overrides the new version only if the caller did not pin `versionId`) or after
 *  (and the new version starts clear). The bin_assets columns are kept as a mirror of the current
 *  version's override for the expand/contract window (0383). Every call is recorded in
 *  bin_scan_override_audit with the version and its verdict at the time.
 *
 *  Org-scoped; 404 if the asset is not in this org, 409 if it has no bytes yet or `versionId` is no
 *  longer the current version. */
export async function setScanOverride(
  assetId: string,
  orgId: string,
  userId: string,
  allow: boolean,
  reason: string | null,
  opts: ScanOverrideOpts = {},
) {
  // An ISO string, not a Date: a raw db.execute parameter goes to postgres-js untyped, and a
  // Date there threw ERR_INVALID_ARG_TYPE, so every override was a 500 (found by #178's tests).
  const now = allow ? new Date().toISOString() : null;
  const by = allow ? userId : null;
  const why = allow ? reason : null;
  return db.transaction(async (tx) => {
    const locked = rowsOf<{ current_version_id: string | null; scan_status: string }>(
      await tx.execute(sql`
        SELECT current_version_id, scan_status FROM bin_assets
        WHERE id = ${assetId} AND org_id = ${orgId}
        FOR UPDATE
      `),
    );
    if (locked.length === 0) throw new NotFoundError('Asset not found');
    const versionId = locked[0]!.current_version_id;
    if (!versionId) throw new ConflictError('Asset has no uploaded content to override');
    if (opts.versionId && opts.versionId !== versionId) {
      throw new ConflictError('A newer version of this file was uploaded. Review it before overriding.');
    }

    const updated = rowsOf<{
      scan_override_at: string | null;
      scan_overridden_by: string | null;
      scan_override_reason: string | null;
      scan_status: string | null;
    }>(
      await tx.execute(sql`
        UPDATE bin_asset_versions
        SET scan_override_at = ${now}::timestamptz,
            scan_overridden_by = ${by},
            scan_override_reason = ${why}
        WHERE id = ${versionId} AND asset_id = ${assetId}
        RETURNING scan_override_at, scan_overridden_by, scan_override_reason, scan_status
      `),
    );
    if (updated.length === 0) throw new NotFoundError('Asset version not found');

    // Expand/contract mirror (0383): the asset columns follow the current version's override.
    await tx.execute(sql`
      UPDATE bin_assets
      SET scan_override_at = ${now}::timestamptz,
          scan_overridden_by = ${by},
          scan_override_reason = ${why}
      WHERE id = ${assetId} AND org_id = ${orgId}
    `);

    const v = updated[0]!;
    await tx.execute(sql`
      INSERT INTO bin_scan_override_audit
        (org_id, asset_id, version_id, action, actor_id, impersonator_id, reason, scan_status)
      VALUES (${orgId}, ${assetId}, ${versionId}, ${allow ? 'grant' : 'revoke'}, ${userId},
              ${opts.impersonatorId ?? null}, ${reason}, ${v.scan_status ?? locked[0]!.scan_status})
    `);

    return {
      id: assetId,
      version_id: versionId,
      scan_override_at: v.scan_override_at,
      scan_overridden_by: v.scan_overridden_by,
      scan_override_reason: v.scan_override_reason,
    };
  });
}
