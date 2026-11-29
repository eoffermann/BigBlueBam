// The one read of an agent's §15 policy row for a gate decision (#475). Server-side, but pure and
// driver agnostic: the host passes its own drizzle `sql` tag and `db.execute`, the shape
// @bigbluebam/auth-core's sqlApiKeyStore uses, so the api, banter-api, bolt-api and the worker
// all read the row the same way.
//
// agentPolicyDecision (agent-policy.ts, #461) is the one decision; this is its one input. The row
// is keyed by agent_user_id alone and owned by the agent's home org, and it is the agent's kill
// switch in every org it acts in. So a gate reads it through the SECURITY DEFINER function
// agent_policy_gate_row(agent_user_id) (migration 0374), which finds it whatever org is bound to
// the connection. An org-bound select of agent_policies sees no row whenever the agent acts
// outside its home org (or when the row's org_id and the agent's users.org_id differ), and a
// missing row denies, so two surfaces reading two ways disagree about the same agent. Admin reads
// (view, list, edit) stay org-bound and are not gate reads.
//
// scripts/lib/agent-policy-single-source.test.mjs fails on agent_policy_gate_row( text outside
// this file, and on an org-bound agent_policies select in a gate-site file.

import type { AgentPolicyGateRow } from './agent-policy.js';

/** A drizzle-style `sql` tag. Typed loosely so any drizzle version's tag fits. */
// biome-ignore lint/suspicious/noExplicitAny: accepts any drizzle sql tag signature
export type SqlTag<T = unknown> = (strings: TemplateStringsArray, ...values: any[]) => T;

export interface AgentPolicyGateReadDeps {
  /** The host's drizzle `sql` template tag. */
  sql: SqlTag;
  /**
   * The host's `db.execute`, called only with what `sql` returned. Returns either a row array or
   * `{ rows }`. (`never` so a host's precisely typed executor fits without a cast.)
   */
  execute: (query: never) => Promise<unknown>;
}

/** The agent's one policy row as a gate reads it, plus the fields the policy check reports. */
export interface AgentPolicyGateRecord extends AgentPolicyGateRow {
  org_id: string;
  enabled: boolean;
  allowed_tools: string[];
  channel_subscriptions: string[];
  updated_at: Date;
  updated_by_name: string | null;
}

function rowsOf(raw: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] } | null)?.rows ?? [])) as Array<
    Record<string, unknown>
  >;
}

const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Map one agent_policy_gate_row result row. Exported for tests. */
export function agentPolicyGateRecordFromRow(r: Record<string, unknown>): AgentPolicyGateRecord {
  const updated = r.updated_at;
  return {
    org_id: String(r.org_id ?? ''),
    enabled: r.enabled === true,
    allowed_tools: stringList(r.allowed_tools),
    channel_subscriptions: stringList(r.channel_subscriptions),
    updated_at: updated instanceof Date ? updated : new Date(String(updated ?? 0)),
    updated_by_name: (r.updated_by_name as string | null | undefined) ?? null,
  };
}

/**
 * Read the agent's policy row for a gate decision, regardless of the bound org. Null when the
 * agent has no row (which agentPolicyDecision denies as POLICY_MISSING).
 */
export async function readAgentPolicyGateRow(
  deps: AgentPolicyGateReadDeps,
  agentUserId: string,
): Promise<AgentPolicyGateRecord | null> {
  const execute = deps.execute as (query: unknown) => Promise<unknown>;
  const raw = await execute(deps.sql`
    SELECT org_id, enabled, allowed_tools, channel_subscriptions, updated_at, updated_by_name
      FROM agent_policy_gate_row(${agentUserId}::uuid)
  `);
  const r = rowsOf(raw)[0];
  return r ? agentPolicyGateRecordFromRow(r) : null;
}

/**
 * The same row as a scalar subquery for a per-row select: the agent's `enabled` flag, or NULL
 * when it has no row. `agentUserId` is a column or value the host's tag can embed (for example
 * drizzle's `agentRunners.user_id`). Pass the tag instantiated with its result type,
 * `agentPolicyGateEnabledSql(sql<boolean | null>, agentRunners.user_id)`, and feed the value to
 * agentPolicyFromGateEnabled.
 */
export function agentPolicyGateEnabledSql<T>(sql: SqlTag<T>, agentUserId: unknown): T {
  return sql`(SELECT g.enabled FROM agent_policy_gate_row(${agentUserId}) g)`;
}

/** The gate row agentPolicyDecision reads from an agentPolicyGateEnabledSql value (null: no row). */
export function agentPolicyFromGateEnabled(enabled: boolean | null | undefined): AgentPolicyGateRow | null {
  return enabled == null ? null : { enabled: enabled === true };
}
