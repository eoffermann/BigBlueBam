// The §15 agent kill switch, decided in one place (#461). Pure; safe in the browser barrel.
//
// An agent_policies row says whether an agent or service user may act at all (enabled), which MCP
// tools it may call (allowed_tools) and which Banter channels its pattern subscriptions may hear
// (channel_subscriptions). Every surface that gates an agent on that row asks agentPolicyDecision:
// the MCP PolicyGate (through the api's checkPolicy), the permission resolver, the Banter pattern
// fan-out in the worker, the Banter subscription "effective" flag, and both agent webhook
// dispatchers. scripts/lib/agent-policy-single-source.test.mjs fails on a second implementation.
//
// The rules:
//   1. A human is not gated by agent_policies. Every other kind (agent, service, and a caller whose
//      kind is unknown) is.
//   2. A gated subject with NO row is denied (POLICY_MISSING). Every agent and service user gets a
//      row when it is created (service-account create, cli, the 0139 backfill), so a missing row is
//      an operator error or a deleted row, and deleting the row is a way to switch an agent off.
//      Before #461 the MCP gate failed closed here while the Banter fan-out and the webhook
//      dispatchers treated a missing row as "no gate".
//   3. enabled = false denies (AGENT_DISABLED).
//   4. A tool surface needs the tool in allowed_tools (an empty list allows nothing).
//   5. A channel surface needs the channel in channel_subscriptions; an EMPTY list means every
//      channel the subscription's own gates admit.
//
// Multi-org (#461): agent_policies is keyed by agent_user_id alone, so an agent has exactly one
// row. Its org_id is the agent's home org (users.org_id), whose admins own and edit it. That one
// row is the agent's kill switch in every org it acts in. A gate read therefore finds the row by
// agent id regardless of the org bound to the connection: through the SECURITY DEFINER function
// agent_policy_gate_row(agent_user_id) (migration 0374), never through an org-bound select that
// would see no row (and, under rule 2, switch the agent off) whenever it acts outside its home org.

export type AgentPolicySubjectKind = 'human' | 'agent' | 'service' | 'unknown';

/** The fields of an agent_policies row a gate reads. */
export interface AgentPolicyGateRow {
  enabled: boolean;
  allowed_tools?: readonly string[] | null;
  channel_subscriptions?: readonly string[] | null;
}

/**
 * What is being gated. `tool` is an MCP tool name or a permission id; `channel` is a Banter
 * channel a pattern subscription listens on; `any` is a surface only the kill switch gates (agent
 * webhook delivery).
 */
export type AgentPolicySurface = { tool: string } | { channel: string } | { any: true };

export type AgentPolicyDenialReason = 'POLICY_MISSING' | 'AGENT_DISABLED' | 'TOOL_NOT_ALLOWED' | 'CHANNEL_NOT_SUBSCRIBED';

export type AgentPolicyDecision =
  | { allowed: true; gated: boolean }
  | { allowed: false; reason: AgentPolicyDenialReason };

/**
 * One allowlist entry against a tool name or permission id.
 *
 *   '*'          every name
 *   'banter.*'   'banter', or any name starting 'banter.' or 'banter_'
 *   'banter_*'   the same (the dotted and underscored forms are aliases)
 *   'bond_get*'  any name starting 'bond_get'
 *   'get_me'     exactly 'get_me'
 *
 * Tool names are `<app>_<verb>` and permission ids are `<app>.<resource>.<verb>`, so a namespace
 * entry matches both separators.
 */
export function matchesAllowlist(pattern: string, name: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*') || pattern.endsWith('_*')) {
    const prefix = pattern.slice(0, -2);
    return name === prefix || name.startsWith(`${prefix}.`) || name.startsWith(`${prefix}_`);
  }
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

/** Whether an allowlist admits a name. An empty list admits nothing. */
export function isToolAllowed(allowedTools: readonly string[] | null | undefined, name: string): boolean {
  if (!allowedTools || allowedTools.length === 0) return false;
  return allowedTools.some((p) => matchesAllowlist(p, name));
}

/** Whether a subject of this kind is gated by agent_policies at all. */
export function isAgentPolicyGated(kind: AgentPolicySubjectKind | string | null | undefined): boolean {
  return kind !== 'human';
}

/** The one decision. `row` is null when the subject has no agent_policies row. */
export function agentPolicyDecision(
  kind: AgentPolicySubjectKind | string | null | undefined,
  row: AgentPolicyGateRow | null | undefined,
  surface: AgentPolicySurface,
): AgentPolicyDecision {
  if (!isAgentPolicyGated(kind)) return { allowed: true, gated: false };
  if (!row) return { allowed: false, reason: 'POLICY_MISSING' };
  if (row.enabled !== true) return { allowed: false, reason: 'AGENT_DISABLED' };
  if ('tool' in surface && !isToolAllowed(row.allowed_tools, surface.tool)) {
    return { allowed: false, reason: 'TOOL_NOT_ALLOWED' };
  }
  if ('channel' in surface) {
    const channels = row.channel_subscriptions ?? [];
    if (channels.length > 0 && !channels.includes(surface.channel)) {
      return { allowed: false, reason: 'CHANNEL_NOT_SUBSCRIBED' };
    }
  }
  return { allowed: true, gated: true };
}
