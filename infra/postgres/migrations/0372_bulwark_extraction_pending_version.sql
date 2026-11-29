-- 0372_bulwark_extraction_pending_version.sql
-- Why: a job for a new version of a contract's document that found an older version's run
--   holding the extraction claim waited for a time sized from its own text, then failed; when the
--   long older run finished, nothing re-queued the new version and the contract stayed extracted
--   from the superseded document (#451). The contract now records the version that is waiting
--   (hash and when it was refused), so the finishing run and the re-drive tick queue it again.
-- Client impact: additive only. Two nullable columns on bulwark_contracts and one new definer
--   function; nothing existing changes.

ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_pending_doc_hash varchar(64);
ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_pending_at timestamptz;

-- Orgs with a waiting document version and no claim held (the re-drive tick's second list). A
-- cross-org read, so a SECURITY DEFINER function that returns org ids only (the 0367 pattern).
CREATE OR REPLACE FUNCTION bulwark_pending_extraction_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bulwark_contracts
   WHERE extraction_pending_doc_hash IS NOT NULL
     AND extraction_claim_token IS NULL
$$;
