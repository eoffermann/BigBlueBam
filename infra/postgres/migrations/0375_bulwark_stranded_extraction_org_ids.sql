-- 0375_bulwark_stranded_extraction_org_ids.sql
-- Why: a contract registered as pending gets one extraction job. When that job is lost (it ran out
--   of attempts while bulwark-api stayed at its extraction cap during a bulk upload, or the enqueue
--   failed) nothing holds a claim and no waiting version is recorded, so the re-drive never saw it
--   and the contract stayed pending forever (#464). The re-drive now also lists never-extracted
--   contracts with no claim and no waiting version that have sat untouched past a threshold; the
--   worker re-queues each one only when the queue holds no live job for it.
-- Client impact: additive only. One new definer function; nothing existing changes.

-- Orgs with a pending, unclaimed contract untouched for p_after_seconds. A cross-org read, so a
-- SECURITY DEFINER function that returns org ids only (the 0367 pattern).
CREATE OR REPLACE FUNCTION bulwark_stranded_extraction_org_ids(p_after_seconds integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bulwark_contracts
   WHERE extraction_status = 'pending'
     AND extraction_claim_token IS NULL
     AND extraction_pending_doc_hash IS NULL
     AND updated_at < now() - make_interval(secs => p_after_seconds)
$$;
