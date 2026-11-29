-- 0368_burn_engine_org_enumerators.sql
-- Why: burn-api's scheduled engines (rollup, revaluation, retention, variance, change-order,
--   claim reaper, calibration, attribution drain) first list the orgs to work on, then run each
--   org inside runInOrgScope. The list was a plain cross-org SELECT on burn_engagements /
--   burn_ingest_events, and every burn_* policy filters on app.current_org_id, so under
--   BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role it returned no orgs and every sweep did nothing
--   (found with the Bulwark gap, #432). These SECURITY DEFINER functions return only org ids (the
--   0325 / 0367 precedent); all row reads stay in the org-bound per-org work.
-- Client impact: additive only. New functions; nothing existing changes.

-- Orgs with any Burn engagement (every org-iterating Burn sweep).
CREATE OR REPLACE FUNCTION burn_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM burn_engagements
$$;

-- Orgs with a pending ingest event (the every-2-minute attribution drain), at most p_limit.
CREATE OR REPLACE FUNCTION burn_pending_ingest_org_ids(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM burn_ingest_events WHERE status = 'pending' LIMIT p_limit
$$;
