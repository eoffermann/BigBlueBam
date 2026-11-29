-- 0383_bin_version_scan_override.sql
-- Why: The admin "false positive, serve it anyway" scan override lived on bin_assets and was never
--   cleared when a new version was uploaded, so Bin's serve gate and Bay's guest links kept serving
--   every later upload of the asset, unscanned or infected (#495). An override now covers exactly
--   one version: it is recorded on bin_asset_versions, and readers honour only the override of the
--   version whose bytes they read. Each grant and revoke is kept in bin_scan_override_audit.
-- Client impact: expand-contract step 1/2. Adds three nullable columns on bin_asset_versions, the
--   audit table, and a trigger that keeps the bin_assets override columns as a mirror of the
--   current version's override (so a new version clears it, also for pods still on the old code).
--   The bin_assets columns and the mirror trigger are dropped in a later release.

ALTER TABLE bin_asset_versions ADD COLUMN IF NOT EXISTS scan_override_at TIMESTAMPTZ;
ALTER TABLE bin_asset_versions ADD COLUMN IF NOT EXISTS scan_overridden_by UUID;
ALTER TABLE bin_asset_versions ADD COLUMN IF NOT EXISTS scan_override_reason TEXT;

-- An existing override was granted while the asset's current version was what the admin looked
-- at, so it moves onto that version only. Superseded versions get none.
UPDATE bin_asset_versions v
   SET scan_override_at = a.scan_override_at,
       scan_overridden_by = a.scan_overridden_by,
       scan_override_reason = a.scan_override_reason
  FROM bin_assets a
 WHERE a.current_version_id = v.id
   AND v.asset_id = a.id
   AND a.scan_override_at IS NOT NULL
   AND v.scan_override_at IS NULL;

-- An override on an asset with no current version covers no bytes.
UPDATE bin_assets
   SET scan_override_at = NULL, scan_overridden_by = NULL, scan_override_reason = NULL
 WHERE current_version_id IS NULL
   AND scan_override_at IS NOT NULL;

-- Expand step: while bin_assets still carries the override columns, they mirror the current
-- version's override. Moving current_version_id copies the new version's override (none, for a
-- fresh upload) in the same statement, so nothing that still reads the asset columns can carry an
-- override across versions.
CREATE OR REPLACE FUNCTION bin_asset_scan_override_mirror() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o_at TIMESTAMPTZ;
  o_by UUID;
  o_reason TEXT;
BEGIN
  IF NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id THEN
    RETURN NEW;
  END IF;
  SELECT v.scan_override_at, v.scan_overridden_by, v.scan_override_reason
    INTO o_at, o_by, o_reason
    FROM bin_asset_versions v
   WHERE v.id = NEW.current_version_id
     AND v.asset_id = NEW.id;
  NEW.scan_override_at := o_at;
  NEW.scan_overridden_by := o_by;
  NEW.scan_override_reason := o_reason;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bin_asset_scan_override_mirror ON bin_assets;
CREATE TRIGGER trg_bin_asset_scan_override_mirror
  BEFORE UPDATE OF current_version_id ON bin_assets
  FOR EACH ROW EXECUTE FUNCTION bin_asset_scan_override_mirror();

-- Who granted or revoked an override, on which version, and what that version's verdict was then.
-- Append-only. No foreign key to the asset or version, so the record outlives a deleted asset.
CREATE TABLE IF NOT EXISTS bin_scan_override_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL,
  version_id UUID NOT NULL,
  action VARCHAR(10) NOT NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  impersonator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  scan_status VARCHAR(20),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  ALTER TABLE bin_scan_override_audit
    ADD CONSTRAINT bin_scan_override_audit_action_check CHECK (action IN ('grant', 'revoke'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_bin_scan_override_audit_asset
  ON bin_scan_override_audit (org_id, asset_id, created_at DESC);
