-- 0374_agent_policy_gate_row.sql
-- Why: agent_policies is keyed by agent_user_id alone, so an agent has one row, owned by its home
--   org, and that row is its kill switch in every org it acts in (#461). The row is RLS-protected
--   by org, so an org-bound read made while the agent acts in another org sees no row, and since a
--   missing row now fails closed everywhere (one shared decision, agentPolicyDecision in
--   @bigbluebam/shared) that read would switch the agent off outside its home org. Gate reads go
--   through this SECURITY DEFINER function instead, which returns only the gate fields of the one
--   row for one agent id (the 0325 / 0371 definer precedent). Admin reads and writes stay org-bound.
-- Client impact: additive only. A new function; nothing existing changes.

CREATE OR REPLACE FUNCTION agent_policy_gate_row(p_agent_user_id uuid)
RETURNS TABLE (
  org_id uuid,
  enabled boolean,
  allowed_tools text[],
  channel_subscriptions uuid[],
  updated_at timestamptz,
  updated_by_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p.org_id,
         p.enabled,
         p.allowed_tools,
         p.channel_subscriptions,
         p.updated_at,
         u.display_name::text
    FROM agent_policies p
    LEFT JOIN users u ON u.id = p.updated_by
   WHERE p.agent_user_id = p_agent_user_id
$$;
