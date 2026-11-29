-- 0382_bin_version_scan_status.sql
-- Why: The AV verdict lived only on bin_assets, where it describes the asset's current version.
--   Bursar's worker pins a version and read the asset-level verdict, so once the asset moved on an
--   unscanned or infected older version read as clean (#493). Every version now carries its own
--   verdict. A trigger copies the asset's verdict onto its current version whenever the verdict or
--   the current version changes, so the scanner's compare-and-set verdict (#484) lands on exactly
--   the version it scanned, and the verdict stays with that version after the asset moves on.
--   Existing current versions take their asset's verdict; older versions keep NULL (no verdict was
--   recorded for them), which every reader refuses.
-- Client impact: additive only. One nullable column (default 'pending' for new rows), a CHECK, a
--   trigger on bin_assets. No API shape is removed.

ALTER TABLE bin_asset_versions ADD COLUMN IF NOT EXISTS scan_status VARCHAR(20);

-- Backfill before the default is set, so versions that are no longer current stay NULL.
UPDATE bin_asset_versions v
   SET scan_status = a.scan_status
  FROM bin_assets a
 WHERE a.current_version_id = v.id
   AND v.scan_status IS DISTINCT FROM a.scan_status;

ALTER TABLE bin_asset_versions ALTER COLUMN scan_status SET DEFAULT 'pending';

DO $$
BEGIN
  ALTER TABLE bin_asset_versions
    ADD CONSTRAINT bin_asset_versions_scan_status_check
    CHECK (scan_status IS NULL OR scan_status IN ('pending', 'clean', 'infected', 'error', 'skipped'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- The asset's verdict is its current version's verdict: copy it onto that version row in the same
-- statement that writes it, whichever writer it is (bin-av-scan, bin-api's new-version paths, the
-- structured editor's trusted re-serialization, a storage-cap recovery).
CREATE OR REPLACE FUNCTION bin_asset_version_scan_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.current_version_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.scan_status IS NOT DISTINCT FROM OLD.scan_status
     AND NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id THEN
    RETURN NULL;
  END IF;
  UPDATE bin_asset_versions
     SET scan_status = NEW.scan_status
   WHERE id = NEW.current_version_id
     AND asset_id = NEW.id
     AND scan_status IS DISTINCT FROM NEW.scan_status;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_bin_asset_version_scan_sync ON bin_assets;
CREATE TRIGGER trg_bin_asset_version_scan_sync
  AFTER INSERT OR UPDATE OF scan_status, current_version_id ON bin_assets
  FOR EACH ROW EXECUTE FUNCTION bin_asset_version_scan_sync();
