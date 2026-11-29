-- 0379_storage_sweep_deferral_backoff.sql
-- Why: Since #469 the bin-av-scan and blank-file-process sweeps leave a row pending when storage
--   fails, with no limit, no system_errors row, and an oldest-first pick of 50, so a few objects
--   that never read blocked every newer upload for good (#482). Each row now carries how many
--   times its storage read was deferred and when it may next be tried: the sweeps pick rows whose
--   time has come, fewest deferrals first, and give a terminal verdict once the cap is reached.
-- Client impact: additive only. New nullable/defaulted columns and partial indexes; bin-api resets
--   the bin_assets pair whenever it sets scan_status back to pending.

ALTER TABLE bin_assets ADD COLUMN IF NOT EXISTS scan_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE bin_assets ADD COLUMN IF NOT EXISTS scan_next_attempt_at timestamptz;

ALTER TABLE blank_submissions ADD COLUMN IF NOT EXISTS file_processing_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE blank_submissions ADD COLUMN IF NOT EXISTS file_processing_next_attempt_at timestamptz;

-- The sweeps' pick: pending rows, fewest deferrals first, then oldest.
CREATE INDEX IF NOT EXISTS idx_bin_assets_scan_pending_sweep
  ON bin_assets (scan_attempts, created_at)
  WHERE scan_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_blank_submissions_file_pending_sweep
  ON blank_submissions (file_processing_attempts, submitted_at)
  WHERE file_processing_status = 'pending';
