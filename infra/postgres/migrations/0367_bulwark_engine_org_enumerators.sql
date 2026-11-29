-- 0367_bulwark_engine_org_enumerators.sql
-- Why: Bulwark's scheduled engines (radar sweep, state-reconcile, retention, gate rebuild, the
--   stale-extraction re-drive) first list the orgs that have Bulwark data, then bind each org and
--   work inside it (#432). The list itself is a cross-org read, and every bulwark_* policy filters
--   on app.current_org_id, so under BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role it returned no orgs
--   and every sweep finished having done nothing. These SECURITY DEFINER functions return only org
--   ids (the 0325 resolver precedent); all row reads stay in the org-bound per-org work.
-- Client impact: additive only. New functions; nothing existing changes.

-- Orgs with any Bulwark contract or inbox event (radar, state-reconcile, retention).
CREATE OR REPLACE FUNCTION bulwark_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id FROM bulwark_contracts
  UNION
  SELECT organization_id FROM bulwark_ingest_events
$$;

-- Orgs with at least one armed obligation (the dispatch-gate rebuild).
CREATE OR REPLACE FUNCTION bulwark_armed_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bulwark_obligations WHERE is_armed
$$;

-- Orgs holding an extraction claim older than p_stale_seconds (the stale-claim re-drive).
CREATE OR REPLACE FUNCTION bulwark_stale_extraction_org_ids(p_stale_seconds integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT organization_id FROM bulwark_contracts
   WHERE extraction_claim_token IS NOT NULL
     AND extraction_claimed_at < now() - make_interval(secs => p_stale_seconds)
$$;
