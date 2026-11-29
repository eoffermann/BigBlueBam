-- 0371_worker_job_org_enumerators.sql
-- Why: Worker jobs read RLS-protected tables on the worker's pool with no org bound (#447). Under
--   BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role every such read sees no row, so each job finishes
--   having done nothing (the gap #432 closed inside bulwark-api, burn-api and bursar-api). The jobs
--   now bind the org per unit of work (apps/worker/src/utils/org-scope.ts). A sweep must first list
--   the orgs it works on, and a job that only knows a row id must first learn that row's org; both
--   are cross-org reads, so they go through these SECURITY DEFINER functions, which return org ids
--   only (the 0325 / 0367-0369 precedent). Every row read stays in the org-bound per-org work.
-- Client impact: additive only. New functions; nothing existing changes.

-- Orgs holding a decided (approved, rejected or expired) proposal for one of p_actions
-- (bulwark-proposal-reconcile, braid-proposal-reconcile).
CREATE OR REPLACE FUNCTION agent_proposal_decided_org_ids(p_actions text[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT org_id
    FROM agent_proposals
   WHERE proposed_action = ANY (p_actions)
     AND status IN ('approved', 'rejected', 'expired')
$$;

-- The org that owns one agent webhook delivery (agent-webhook-dispatch; NULL when absent).
CREATE OR REPLACE FUNCTION agent_webhook_delivery_org_id(p_delivery_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT org_id FROM agent_webhook_deliveries WHERE id = p_delivery_id
$$;

-- Orgs with a delivery dead-lettered since p_since (agent-webhook-dlq).
CREATE OR REPLACE FUNCTION agent_webhook_dead_letter_org_ids(p_since timestamptz)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT org_id
    FROM agent_webhook_deliveries
   WHERE status = 'dead_lettered'
     AND last_attempt_at >= p_since
$$;

-- Orgs with an overdue, open task not yet alerted for its due date (bam-task-overdue-sweep).
-- The org comes from tasks.org_id with the project's org as the fallback, as in the sweep.
CREATE OR REPLACE FUNCTION bam_overdue_task_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT COALESCE(t.org_id, p.org_id)
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
   WHERE t.due_date < CURRENT_DATE
     AND t.overdue_alerted_at IS NULL
     AND t.completed_at IS NULL
$$;

-- The org that owns one scheduled Banter message (banter-scheduled-post; NULL when absent).
CREATE OR REPLACE FUNCTION banter_scheduled_message_org_id(p_message_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT org_id FROM banter_scheduled_messages WHERE id = p_message_id
$$;

-- Orgs with a pending scheduled Banter message (the boot-time reconcile).
CREATE OR REPLACE FUNCTION banter_scheduled_pending_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT org_id FROM banter_scheduled_messages WHERE status = 'pending'
$$;

-- Orgs with any Basis data (metric snapshot, movement scan, explain, retention sweep).
CREATE OR REPLACE FUNCTION basis_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id FROM basis_metrics
  UNION
  SELECT organization_id FROM basis_org_settings
  UNION
  SELECT organization_id FROM basis_explanations
  UNION
  SELECT DISTINCT organization_id FROM basis_metric_snapshots
$$;

-- Orgs with Braid settings (braid-rescan, braid-candidate-retention).
CREATE OR REPLACE FUNCTION braid_engine_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT organization_id FROM braid_org_settings
$$;
