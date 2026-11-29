-- 0366_bulwark_extraction_claim.sql
-- Why: a worker call to run-extraction that timed out kept running in bulwark-api, and each
--   BullMQ retry started another full LLM extraction of the same contract from chunk 0 (#426).
--   The first call now claims the contract row with a random token and heartbeats it per chunk; a
--   retry that finds a live claim starts nothing, and a claim whose holder died is reclaimable
--   once it goes stale.
-- Client impact: additive only. Two nullable columns on bulwark_contracts; existing rows keep both
--   NULL (unclaimed).

ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_claim_token uuid;
ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_claimed_at timestamptz;
