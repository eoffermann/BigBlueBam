-- 0378_org_enumerators_live_orgs_only.sql
-- Why: The SECURITY DEFINER org enumerators from 0367 (bulwark), 0368 (burn), 0369 (bursar),
--   0371 (worker jobs), 0372 and 0376 (bulwark pending and stranded extraction) returned any organization_id found in their source rows, so a row left
--   behind for an organization that no longer exists (#466: Bastion's DB test cleanup bypassed the
--   FK cascades) made the Bulwark radar sweep try to write bulwark_org_settings for a missing org
--   every 15 minutes and fail on the FK. Each function is redefined to return only org ids present
--   in organizations AND not soft-deleted (organizations.deleted_at IS NULL, 0191): a soft-deleted
--   org's rows survive for audit, but no scheduled engine should keep working on its behalf. The
--   two single-row lookups return NULL for such an org, which their callers already treat as
--   "absent". Same signatures, same org-ids-only return shape, same search_path pinning.
-- Client impact: none. CREATE OR REPLACE of existing functions; signatures and return types unchanged.

-- ── 0367 bulwark ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION bulwark_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM (SELECT organization_id FROM bulwark_contracts
          UNION
          SELECT organization_id FROM bulwark_ingest_events) s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION bulwark_armed_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT b.organization_id
    FROM bulwark_obligations b
    JOIN organizations o ON o.id = b.organization_id AND o.deleted_at IS NULL
   WHERE b.is_armed
$$;

CREATE OR REPLACE FUNCTION bulwark_stale_extraction_org_ids(p_stale_seconds integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT c.organization_id
    FROM bulwark_contracts c
    JOIN organizations o ON o.id = c.organization_id AND o.deleted_at IS NULL
   WHERE c.extraction_claim_token IS NOT NULL
     AND c.extraction_claimed_at < now() - make_interval(secs => p_stale_seconds)
$$;

-- 0372: orgs with a waiting document version and no claim held (the re-drive tick's second list).
CREATE OR REPLACE FUNCTION bulwark_pending_extraction_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT c.organization_id
    FROM bulwark_contracts c
    JOIN organizations o ON o.id = c.organization_id AND o.deleted_at IS NULL
   WHERE c.extraction_pending_doc_hash IS NOT NULL
     AND c.extraction_claim_token IS NULL
$$;

-- 0376: orgs with a pending, unclaimed contract untouched for p_after_seconds (the re-drive's
-- stranded-contract list).
CREATE OR REPLACE FUNCTION bulwark_stranded_extraction_org_ids(p_after_seconds integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT c.organization_id
    FROM bulwark_contracts c
    JOIN organizations o ON o.id = c.organization_id AND o.deleted_at IS NULL
   WHERE c.extraction_status = 'pending'
     AND c.extraction_claim_token IS NULL
     AND c.extraction_pending_doc_hash IS NULL
     AND c.updated_at < now() - make_interval(secs => p_after_seconds)
$$;

-- ── 0368 burn ────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION burn_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT e.organization_id
    FROM burn_engagements e
    JOIN organizations o ON o.id = e.organization_id AND o.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION burn_pending_ingest_org_ids(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT i.organization_id
    FROM burn_ingest_events i
    JOIN organizations o ON o.id = i.organization_id AND o.deleted_at IS NULL
   WHERE i.status = 'pending'
   LIMIT p_limit
$$;

-- ── 0369 bursar ──────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION bursar_pending_spend_org_ids(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM bursar_spend_events s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
   WHERE s.drift_evaluated_at IS NULL
   GROUP BY s.organization_id
   ORDER BY min(s.occurred_on) ASC
   LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION bursar_renewal_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT a.organization_id
    FROM bursar_awards a
    JOIN organizations o ON o.id = a.organization_id AND o.deleted_at IS NULL
   WHERE a.status = 'active' AND a.term_end IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION bursar_stale_work_org_ids(p_lease_ms bigint)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM (SELECT organization_id FROM bursar_extraction_runs
           WHERE status = 'running'
             AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => p_lease_ms / 1000.0))
          UNION
          SELECT organization_id FROM bursar_offers
           WHERE normalization_status = 'parsing'
             AND updated_at < now() - make_interval(secs => p_lease_ms / 1000.0)) s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION bursar_open_mismatch_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT m.organization_id
    FROM bursar_mismatches m
    JOIN organizations o ON o.id = m.organization_id AND o.deleted_at IS NULL
   WHERE m.status = 'open'
$$;

CREATE OR REPLACE FUNCTION bursar_settings_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM bursar_org_settings s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION bursar_pending_draft_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT d.organization_id
    FROM bursar_drafts d
    JOIN organizations o ON o.id = d.organization_id AND o.deleted_at IS NULL
   WHERE d.status = 'pending'
$$;

-- ── 0371 worker jobs ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION agent_proposal_decided_org_ids(p_actions text[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT p.org_id
    FROM agent_proposals p
    JOIN organizations o ON o.id = p.org_id AND o.deleted_at IS NULL
   WHERE p.proposed_action = ANY (p_actions)
     AND p.status IN ('approved', 'rejected', 'expired')
$$;

-- NULL when the delivery is absent or its org is missing or soft-deleted.
CREATE OR REPLACE FUNCTION agent_webhook_delivery_org_id(p_delivery_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT d.org_id
    FROM agent_webhook_deliveries d
    JOIN organizations o ON o.id = d.org_id AND o.deleted_at IS NULL
   WHERE d.id = p_delivery_id
$$;

CREATE OR REPLACE FUNCTION agent_webhook_dead_letter_org_ids(p_since timestamptz)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT d.org_id
    FROM agent_webhook_deliveries d
    JOIN organizations o ON o.id = d.org_id AND o.deleted_at IS NULL
   WHERE d.status = 'dead_lettered'
     AND d.last_attempt_at >= p_since
$$;

CREATE OR REPLACE FUNCTION bam_overdue_task_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT o.id
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN organizations o ON o.id = COALESCE(t.org_id, p.org_id) AND o.deleted_at IS NULL
   WHERE t.due_date < CURRENT_DATE
     AND t.overdue_alerted_at IS NULL
     AND t.completed_at IS NULL
$$;

-- NULL when the message is absent or its org is missing or soft-deleted.
CREATE OR REPLACE FUNCTION banter_scheduled_message_org_id(p_message_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT m.org_id
    FROM banter_scheduled_messages m
    JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
   WHERE m.id = p_message_id
$$;

CREATE OR REPLACE FUNCTION banter_scheduled_pending_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT m.org_id
    FROM banter_scheduled_messages m
    JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
   WHERE m.status = 'pending'
$$;

CREATE OR REPLACE FUNCTION basis_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM (SELECT organization_id FROM basis_metrics
          UNION
          SELECT organization_id FROM basis_org_settings
          UNION
          SELECT organization_id FROM basis_explanations
          UNION
          SELECT organization_id FROM basis_metric_snapshots) s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION braid_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.organization_id
    FROM braid_org_settings s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
$$;
