-- 0381_storage_cap_recovery_count.sql
-- Why: The #485 recovery pass put a row the storage cap failed back to pending whenever its object
--   answered a stat, but the Bin scan needs a full read, so an object that answers HEAD and fails
--   GET cycled between the cap and pending every ~7 hours forever (#490). Each row now counts how
--   many times it went back to pending, and the worker stops recovering it at a fixed cap.
-- Client impact: additive only. Two defaulted columns; bin-api resets scan_recoveries with the
--   other scan columns whenever new bytes are uploaded.

ALTER TABLE bin_assets ADD COLUMN IF NOT EXISTS scan_recoveries integer NOT NULL DEFAULT 0;

ALTER TABLE blank_submissions ADD COLUMN IF NOT EXISTS file_processing_recoveries integer NOT NULL DEFAULT 0;
