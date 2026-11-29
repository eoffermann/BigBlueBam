-- 0365_bulwark_radar_sweep_lease.sql
-- Why: the Bulwark radar sweep guarded itself with a session advisory lock taken and released
--   through the connection pool, so the unlock ran on a different connection, the lock leaked and
--   every later sweep for that org was skipped (#425). The guard is now a row lease on the org's
--   settings row: one statement claims it with a random token and an expiry, the holder renews it,
--   and release clears it only while the token still matches, so pool routing cannot leak it and a
--   crashed sweep frees it when the lease expires.
-- Client impact: additive only. Two nullable columns on bulwark_org_settings; existing rows keep
--   both NULL (no lease held).

ALTER TABLE bulwark_org_settings ADD COLUMN IF NOT EXISTS radar_lease_token uuid;
ALTER TABLE bulwark_org_settings ADD COLUMN IF NOT EXISTS radar_lease_expires_at timestamptz;
