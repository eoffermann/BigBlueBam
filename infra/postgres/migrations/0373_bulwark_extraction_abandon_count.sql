-- 0373_bulwark_extraction_abandon_count.sql
-- Why: the five-minute re-drive re-queued every contract whose extraction claim went stale, with no
--   per-contract limit, so a contract whose run always killed bulwark-api (an out-of-memory document,
--   a native crash) was re-driven forever and took the other extractions on its replica down each
--   cycle (#452). The contract now counts its consecutive abandoned runs and, at the limit, is parked
--   as failed with a reason a person can read, and is not re-driven until someone re-extracts it.
-- Client impact: additive only. Two columns on bulwark_contracts (a counter defaulting to 0 and a
--   nullable reason).

ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_abandon_count integer NOT NULL DEFAULT 0;
ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_error text;
