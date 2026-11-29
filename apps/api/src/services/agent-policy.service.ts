import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Redis } from 'ioredis';
import {
  agentPolicyDecision,
  isToolAllowed,
  matchesAllowlist,
  readAgentPolicyGateRow as readSharedGateRow,
  type AgentPolicyGateRecord,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { agentPolicies } from '../db/schema/agent-policies.js';
import { agentRunners } from '../db/schema/agent-runners.js';
import { users } from '../db/schema/users.js';

/**
 * Agent-policy service (AGENTIC_TODO §15, Wave 5).
 *
 * Drives the fail-closed policy check the MCP register-tool wrapper runs on
 * every tool invocation by a service-account caller. Policies are owned by
 * humans; every agent/service user has a permissive default backfilled by
 * migration 0139.
 *
 * Allowlist semantics:
 *   - A single entry `'*'` means allow every tool.
 *   - Otherwise an entry like `banter.*` matches any tool whose name starts
 *     with `banter.` OR equals `banter`. Entries without a trailing `.*` are
 *     exact-match only.
 *
 * Core tools (`get_server_info`, `get_me`, `agent_heartbeat`) are permitted
 * independently of this list; the register-tool wrapper short-circuits them
 * before consulting the policy. They are NOT special-cased here so this
 * service stays the single truth for "did the operator allow this tool".
 */

const REDIS_INVALIDATE_CHANNEL = 'agent_policies:invalidate';

export type AgentPolicyRow = {
  agent_user_id: string;
  org_id: string;
  enabled: boolean;
  allowed_tools: string[];
  channel_subscriptions: string[];
  rate_limit_override: number | null;
  notes: string | null;
  updated_at: Date;
  updated_by: string;
};

export type AgentPolicyWithActor = AgentPolicyRow & {
  updated_by_user: { id: string; name: string } | null;
};

export type SetPolicyPatch = {
  enabled?: boolean;
  allowed_tools?: string[];
  channel_subscriptions?: string[];
  rate_limit_override?: number | null;
  notes?: string | null;
};

export type CheckResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: 'AGENT_DISABLED' | 'TOOL_NOT_ALLOWED';
      agent_user_id: string;
      disabled_at: string | null;
      contact: string | null;
    };

export type SetPolicyResult = AgentPolicyWithActor & {
  confirmation_required: boolean;
};

export type ListPolicyRow = {
  agent_user_id: string;
  agent_name: string;
  enabled: boolean;
  allowed_tool_count: number;
  last_heartbeat_at: string | null;
  updated_at: string;
  created_by: { id: string; display_name: string | null } | null;
};

function normalize(raw: typeof agentPolicies.$inferSelect): AgentPolicyRow {
  return {
    agent_user_id: raw.agent_user_id,
    org_id: raw.org_id,
    enabled: raw.enabled,
    allowed_tools: raw.allowed_tools as string[],
    channel_subscriptions: raw.channel_subscriptions as string[],
    rate_limit_override: raw.rate_limit_override ?? null,
    notes: raw.notes ?? null,
    updated_at: raw.updated_at,
    updated_by: raw.updated_by,
  };
}

// The allowlist matcher lives with the one policy decision in @bigbluebam/shared (#461);
// re-exported so existing importers keep working.
export { isToolAllowed, matchesAllowlist };

/** The gate fields of an agent's one policy row, read regardless of the bound org. */
export type AgentPolicyGateRead = AgentPolicyGateRecord;

/**
 * Read the agent's policy row for a GATE decision (#461), through the one shared reader
 * (readAgentPolicyGateRow in @bigbluebam/shared, #475), which goes through the SECURITY DEFINER
 * agent_policy_gate_row (migration 0374) so the row is found whatever org is bound. Admin reads
 * (getPolicy, listPolicies) stay org-bound. Null when the agent has no row.
 */
export function readAgentPolicyGateRow(agent_user_id: string): Promise<AgentPolicyGateRead | null> {
  return readSharedGateRow({ sql, execute: (q: Parameters<typeof db.execute>[0]) => db.execute(q) }, agent_user_id);
}

/**
 * Look up the policy row for an agent, joined with the updater's display name,
 * for the admin surface (view, edit). Org-bound: it sees the row only in the
 * agent's home org. Returns null when the row does not exist. A null here is
 * NOT a gate decision; gates read readAgentPolicyGateRow and decide with
 * agentPolicyDecision, where a missing row denies (#461).
 */
export async function getPolicy(agent_user_id: string): Promise<AgentPolicyWithActor | null> {
  const rows = await db
    .select({
      policy: agentPolicies,
      updater_id: users.id,
      updater_name: users.display_name,
    })
    .from(agentPolicies)
    .leftJoin(users, eq(agentPolicies.updated_by, users.id))
    .where(eq(agentPolicies.agent_user_id, agent_user_id))
    .limit(1);

  if (rows.length === 0) return null;
  const row = rows[0]!;
  return {
    ...normalize(row.policy),
    updated_by_user: row.updater_id
      ? { id: row.updater_id, name: row.updater_name ?? '' }
      : null,
  };
}

/**
 * Upsert a policy. Returns `confirmation_required: true` when the call would
 * flip `enabled: false` on an already-enabled policy (kill-switch path). The
 * caller is expected to re-submit with a `confirmation_token` via the
 * confirm_action flow; Wave 5 §15 leaves the token binding to the MCP tool
 * wrapper (agent_policy_set) since this service is transport-agnostic.
 *
 * When the patch actually flips enabled: false, publishes an invalidate
 * message to Redis so live MCP sessions can drop the policy from their cache.
 */
export async function setPolicy(
  agent_user_id: string,
  patch: SetPolicyPatch,
  actor: { id: string; org_id: string },
  redis: Redis | null,
): Promise<SetPolicyResult | { error: 'NOT_AN_AGENT' | 'CROSS_ORG' }> {
  const [target] = await db
    .select({ id: users.id, org_id: users.org_id, kind: users.kind })
    .from(users)
    .where(eq(users.id, agent_user_id))
    .limit(1);

  if (!target || (target.kind !== 'agent' && target.kind !== 'service')) {
    return { error: 'NOT_AN_AGENT' };
  }
  if (target.org_id !== actor.org_id) {
    return { error: 'CROSS_ORG' };
  }

  const existing = await getPolicy(agent_user_id);

  // Detect the "disable a live agent" case so the tool layer can demand
  // confirm_action. The detection applies on the PRE-write state so the
  // caller can see whether they are about to flip the enabled bit.
  const willDisable =
    patch.enabled === false && (existing?.enabled ?? true) === true;

  const valueSet: Record<string, unknown> = {
    updated_by: actor.id,
    updated_at: new Date(),
  };
  if (patch.enabled !== undefined) valueSet.enabled = patch.enabled;
  if (patch.allowed_tools !== undefined) valueSet.allowed_tools = patch.allowed_tools;
  if (patch.channel_subscriptions !== undefined) {
    valueSet.channel_subscriptions = patch.channel_subscriptions;
  }
  if (patch.rate_limit_override !== undefined) {
    valueSet.rate_limit_override = patch.rate_limit_override;
  }
  if (patch.notes !== undefined) valueSet.notes = patch.notes;

  if (existing) {
    await db
      .update(agentPolicies)
      .set(valueSet)
      .where(eq(agentPolicies.agent_user_id, agent_user_id));
  } else {
    // New rows need org_id, enabled, allowed_tools defaults.
    await db.insert(agentPolicies).values({
      agent_user_id,
      org_id: target.org_id,
      enabled: patch.enabled ?? true,
      allowed_tools: patch.allowed_tools ?? ['*'],
      channel_subscriptions: patch.channel_subscriptions ?? [],
      rate_limit_override: patch.rate_limit_override ?? null,
      notes: patch.notes ?? null,
      updated_by: actor.id,
    });
  }

  const after = await getPolicy(agent_user_id);
  if (!after) {
    // Shouldn't happen post-upsert, but keep the type safe.
    return { error: 'NOT_AN_AGENT' };
  }

  // Publish invalidation so live MCP sessions drop the cache entry. Fire
  // and forget; a Redis outage degrades to TTL-only invalidation (5s).
  if (redis) {
    try {
      await redis.publish(REDIS_INVALIDATE_CHANNEL, agent_user_id);
    } catch {
      // Intentionally swallowed: the caller already committed the write.
    }
  }

  // #470: the api's cached PermissionContext (perms:ctx, 300 s TTL) also carries the policy
  // gate, so drop it for every org the agent works in; otherwise a disabled agent's key keeps
  // passing requireCan on REST routes until the TTL lapses. Since 0374 the one policy row
  // gates the agent in every org, so every membership is invalidated, plus the 'global' key.
  // Lazy import: permissions.service imports this module.
  // #477: the org list comes from the 0311 definer function auth_user_live_memberships, not a
  // plain organization_memberships read, which RLS limits to the caller's (home) org under
  // BBB_RLS_ENFORCE=1 and would leave the agent's other-org entries cached. It is read through
  // the one auth-core org-context store, never a private call to the function (#350).
  try {
    const { invalidatePermissionsForUser } = await import('./permissions.service.js');
    const { orgContextStore } = await import('./auth-identity.service.js');
    const memberships = await orgContextStore.loadLiveMemberships(agent_user_id);
    const orgIds = new Set<string | undefined>([undefined, target.org_id, ...memberships.map((m) => m.org_id)]);
    await Promise.all([...orgIds].map((orgId) => invalidatePermissionsForUser(agent_user_id, orgId)));
  } catch {
    // Best effort, like the publish above: the write is committed and the TTL still bounds staleness.
  }

  return { ...after, confirmation_required: willDisable };
}

/**
 * List policies for an org, joined with `agent_runners` so the UI can show
 * liveness (last_heartbeat_at) alongside the enabled/allowed-tools state.
 * `enabled_only=true` returns only disabled rows (inverted sense; the flag
 * name matches the intuition "show me who is currently disabled and needs
 * attention" — the spec uses `enabled_only` to mean "filter by the enabled
 * dimension"; callers pass `enabled_only=true` to get the currently-
 * enabled-false set). Kept defensive: accept both interpretations via an
 * explicit `enabled` tri-state if future callers want it.
 */
export async function listPolicies(
  org_id: string,
  opts: { enabled_only?: boolean } = {},
): Promise<ListPolicyRow[]> {
  const conditions = [eq(agentPolicies.org_id, org_id)];
  if (opts.enabled_only === true) {
    conditions.push(eq(agentPolicies.enabled, true));
  }

  const creators = alias(users, 'creators');

  const rows = await db
    .select({
      agent_user_id: agentPolicies.agent_user_id,
      agent_name: users.display_name,
      created_by_id: users.created_by,
      enabled: agentPolicies.enabled,
      allowed_tools: agentPolicies.allowed_tools,
      updated_at: agentPolicies.updated_at,
      last_heartbeat_at: agentRunners.last_heartbeat_at,
      creator_id: creators.id,
      creator_name: creators.display_name,
    })
    .from(agentPolicies)
    .leftJoin(users, eq(agentPolicies.agent_user_id, users.id))
    .leftJoin(agentRunners, eq(agentRunners.user_id, agentPolicies.agent_user_id))
    .leftJoin(creators, eq(users.created_by, creators.id))
    .where(and(...conditions))
    .orderBy(sql`${agentPolicies.enabled} ASC`, sql`${agentPolicies.updated_at} DESC`);

  return rows.map((r) => ({
    agent_user_id: r.agent_user_id,
    agent_name: r.agent_name ?? '',
    enabled: r.enabled,
    allowed_tool_count: (r.allowed_tools as string[]).length,
    last_heartbeat_at: r.last_heartbeat_at ? r.last_heartbeat_at.toISOString() : null,
    updated_at: r.updated_at.toISOString(),
    created_by:
      r.creator_id && r.created_by_id
        ? { id: r.creator_id, display_name: r.creator_name }
        : null,
  }));
}

/**
 * Canonical "may this agent run this tool?" check. Called by the MCP
 * register-tool wrapper on every service-account invocation. Returns
 * `allowed: false` with a reason code the wrapper surfaces verbatim.
 *
 * The decision is agentPolicyDecision from @bigbluebam/shared (#461), the
 * same one the Banter fan-out and the webhook dispatchers use. NO row means
 * allowed:false (AGENT_DISABLED on the wire): every agent gets a row when it
 * is created, so a miss is an operator error or a deleted row.
 *
 * The row is read regardless of the bound org (readAgentPolicyGateRow), so an
 * agent acting outside its home org is gated by its one row rather than
 * switched off. `viewer` is the asker: anyone other than the agent itself
 * who is not in the row's org is answered as if there were no row, so the
 * route discloses nothing about another org's agents.
 */
export async function checkPolicy(
  agent_user_id: string,
  tool_name: string,
  viewer?: { id: string; org_id: string | null | undefined },
): Promise<CheckResult> {
  let row = await readAgentPolicyGateRow(agent_user_id);
  if (row && viewer && viewer.id !== agent_user_id && row.org_id !== viewer.org_id) row = null;
  const decision = agentPolicyDecision('unknown', row, { tool: tool_name });
  if (decision.allowed) return { allowed: true };
  const contact = row?.updated_by_name ?? null;
  switch (decision.reason) {
    case 'TOOL_NOT_ALLOWED':
      return { allowed: false, reason: 'TOOL_NOT_ALLOWED', agent_user_id, disabled_at: null, contact };
    case 'AGENT_DISABLED':
      return {
        allowed: false,
        reason: 'AGENT_DISABLED',
        agent_user_id,
        disabled_at: row ? row.updated_at.toISOString() : null,
        contact,
      };
    default:
      // POLICY_MISSING (and a channel reason, which a tool surface never yields).
      return { allowed: false, reason: 'AGENT_DISABLED', agent_user_id, disabled_at: null, contact: null };
  }
}

// Test harness export.
export const __test__ = {
  normalize,
  REDIS_INVALIDATE_CHANNEL,
};
