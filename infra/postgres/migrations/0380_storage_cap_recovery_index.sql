-- 0380_storage_cap_recovery_index.sql
-- Why: The storage cap from #482 failed every pending Bin upload and Blank submission for good
--   when storage was down for more than about 6 hours (#485). Each bin-av-scan and
--   blank-file-process sweep now first checks rows the cap failed and puts them back to pending
--   once their objects answer. These partial indexes keep that every-minute check from scanning
--   the whole table. The predicates match the literals the worker inlines (STORAGE_DEFER_CAP = 12;
--   Bin rows capped before #485 kept 11).
-- Client impact: additive only. Two partial indexes; no column or data change.

CREATE INDEX IF NOT EXISTS idx_bin_assets_scan_storage_capped
  ON bin_assets (scan_next_attempt_at)
  WHERE scan_status = 'error' AND scan_attempts >= 11;

CREATE INDEX IF NOT EXISTS idx_blank_submissions_file_storage_capped
  ON blank_submissions (file_processing_next_attempt_at)
  WHERE file_processing_status = 'failed' AND file_processing_attempts >= 12;
