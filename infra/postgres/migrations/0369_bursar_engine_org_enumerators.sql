-- 0369_bursar_engine_org_enumerators.sql
-- Why: bursar-api's scheduled engines (drift sweep, renewal radar, stale-work reaper,
--   mismatch-reconcile, retention, weekly digest, draft-reconcile) first list the orgs to work on,
--   then run each org inside runInOrgScope. Each list was a plain cross-org SELECT on a bursar_*
--   table, and every bursar_* policy filters on app.current_org_id, so under BBB_RLS_ENFORCE=1 with
--   a NOBYPASSRLS role it returned no orgs and every sweep did nothing (found with the Bulwark gap,
--   #432; the reaper's comment already said it "needs the maintenance role", which never existed).
--   These SECURITY DEFINER functions return only org ids (the 0325 / 0367 precedent); all row
--   reads stay in the org-bound per-org work.
-- Client impact: additive only. New functions; nothing existing changes.

-- Orgs holding un-evaluated spend, oldest first, at most p_limit (the drift sweep's org budget).
CREATE OR REPLACE FUNCTION bursar_pending_spend_org_ids(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id
    FROM bursar_spend_events
   WHERE drift_evaluated_at IS NULL
   GROUP BY organization_id
   ORDER BY min(occurred_on) ASC
   LIMIT p_limit
$$;

-- Orgs with an active award that has a term end (the renewal radar).
CREATE OR REPLACE FUNCTION bursar_renewal_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bursar_awards WHERE status = 'active' AND term_end IS NOT NULL
$$;

-- Orgs with a derivation run or an offer parse whose heartbeat is older than p_lease_ms (the reaper).
CREATE OR REPLACE FUNCTION bursar_stale_work_org_ids(p_lease_ms bigint)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id FROM bursar_extraction_runs
   WHERE status = 'running'
     AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => p_lease_ms / 1000.0))
  UNION
  SELECT organization_id FROM bursar_offers
   WHERE normalization_status = 'parsing'
     AND updated_at < now() - make_interval(secs => p_lease_ms / 1000.0)
$$;

-- Orgs with an open mismatch finding (mismatch-reconcile).
CREATE OR REPLACE FUNCTION bursar_open_mismatch_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bursar_mismatches WHERE status = 'open'
$$;

-- Orgs with a Bursar settings row (retention, weekly digest).
CREATE OR REPLACE FUNCTION bursar_settings_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id FROM bursar_org_settings
$$;

-- Orgs with a pending draft (draft-reconcile).
CREATE OR REPLACE FUNCTION bursar_pending_draft_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bursar_drafts WHERE status = 'pending'
$$;
