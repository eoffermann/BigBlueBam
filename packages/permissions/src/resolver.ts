// The 7-step resolver. Pure function over a PermissionContext; no I/O.
// See docs/permissions-overhaul-plan.md "Resolution algorithm" for the
// full prose specification.

import {
  ALWAYS_PERMITTED,
  PERMISSIONS_BY_ID,
  REST_PERMISSION_TO_TOOLS,
  TOOL_TO_PERMISSION,
} from './generated/permissions.js';
import type {
  AccountGroupMembership,
  AccountPermissionRow,
  Decision,
  PermissionContext,
  PermissionScope,
  ResolveOptions,
  ResolveResult,
  ScopeType,
} from './types.js';

const READ_VERBS: ReadonlySet<string> = new Set([
  'list', 'get', 'search', 'view', 'browse', 'query', 'read', 'find', 'count',
  'preview', 'export', 'summarize', 'detail', 'graph', 'audit',
]);

// API-key `read_write` scope refuses anything marked is_destructive in the
// catalog (verbs like delete/archive/transfer/set_role/invite/remove). Used
// as a fallback verb-list when the permission isn't in the catalog yet.
//
// Wave A used this verb set as the source of truth; Wave B follow-up
// switched the *primary* check to the catalog's is_destructive column so
// the catalog can be extended without redeploying the resolver.
const FALLBACK_DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set([
  'delete', 'archive', 'transfer', 'set_role', 'invite', 'remove',
  'destroy', 'purge', 'wipe', 'demote', 'promote', 'cancel',
]);

/**
 * Helpdesk namespace short-circuit. Per the user's design decision (see
 * docs/permissions-overhaul-plan.md "Decisions resolved"), helpdesk-api
 * keeps its isolated customer-portal auth model and its ~47 actions
 * always-resolve-allow for any authenticated session. The catalog still
 * lists them so the operator can audit the surface, but the resolver
 * short-circuits before any group/override logic kicks in. Mirrors the
 * always-permitted core idiom but applied to a whole namespace.
 */
const HELPDESK_NAMESPACE_PREFIX = 'helpdesk.';

/**
 * Glob-prefix match used for agent_policies allowed_tools. Same semantics
 * as matchesAllowlist in apps/api/src/services/agent-policy.service.ts so
 * the resolver decision stays consistent with the §15 outer gate:
 *   '*'         matches everything
 *   'banter.*'  matches 'banter', 'banter_<rest>' and 'banter.<rest>'
 *   'banter_*'  matches 'banter' and 'banter_<rest>'
 *   'create_*'  any other trailing '*' is a plain prefix match
 *   otherwise   exact match
 */
export function matchesAllowedToolPattern(pattern: string, name: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2);
    return name === prefix || name.startsWith(prefix + '_') || name.startsWith(prefix + '.');
  }
  if (pattern.endsWith('_*')) {
    const prefix = pattern.slice(0, -2);
    return name === prefix || name.startsWith(prefix + '_');
  }
  if (pattern.endsWith('*')) {
    return name.startsWith(pattern.slice(0, -1));
  }
  return name === pattern;
}

/**
 * Glob match of an allowed_tools pattern against a permission id, used only
 * when no tool name is known. A '<prefix>.*' or '<prefix>_*' pattern covers
 * '<prefix>', '<prefix>.<rest>' and '<prefix>_<rest>', so the documented
 * 'banter_*' form keeps covering the banter.* permission ids that
 * banter-api routes require.
 */
export function matchesAllowedPermissionPattern(pattern: string, permissionId: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*') || pattern.endsWith('_*')) {
    const prefix = pattern.slice(0, -2);
    return (
      permissionId === prefix ||
      permissionId.startsWith(prefix + '.') ||
      permissionId.startsWith(prefix + '_')
    );
  }
  if (pattern.endsWith('*')) {
    return permissionId.startsWith(pattern.slice(0, -1));
  }
  return permissionId === pattern;
}

// Permission id -> every MCP tool linked to it, built on first use: the
// tools that map to the id themselves (reverse of TOOL_TO_PERMISSION) plus
// the tools whose REST route requires it (REST_PERMISSION_TO_TOOLS).
let permissionToTools: Map<string, string[]> | null = null;
function toolsForPermission(permissionId: string): readonly string[] {
  if (!permissionToTools) {
    const sets = new Map<string, Set<string>>();
    const add = (perm: string, tool: string) => {
      const set = sets.get(perm);
      if (set) set.add(tool);
      else sets.set(perm, new Set([tool]));
    };
    for (const [tool, perm] of TOOL_TO_PERMISSION) add(perm, tool);
    for (const [perm, tools] of REST_PERMISSION_TO_TOOLS) for (const tool of tools) add(perm, tool);
    permissionToTools = new Map([...sets].map(([perm, set]) => [perm, [...set]]));
  }
  return permissionToTools.get(permissionId) ?? [];
}

/**
 * Does the agent policy's allowed_tools list cover this action?
 *
 * allowed_tools holds MCP tool-name globs (the §15 contract). When the
 * caller names the tool being invoked (the MCP path), the globs are matched
 * against that tool name only, exactly as the §15 outer gate does.
 *
 * With no tool name (a REST request, including the REST call an MCP tool
 * makes on the agent's behalf), the action is covered when a glob matches
 * the permission id itself, or matches any MCP tool linked to the
 * permission: one that maps to it, or one whose REST route requires it. So
 * a policy that allows 'create_task' also covers POST /projects/:id/tasks.
 * The tool name is never read from the request, so a direct REST caller
 * cannot widen its own coverage.
 */
function agentPolicyCovers(
  allowedTools: readonly string[],
  permissionId: string,
  toolName: string | null | undefined,
): boolean {
  if (toolName) {
    return allowedTools.some((p) => matchesAllowedToolPattern(p, toolName));
  }
  const tools = toolsForPermission(permissionId);
  return allowedTools.some(
    (p) => matchesAllowedPermissionPattern(p, permissionId) || tools.some((t) => matchesAllowedToolPattern(p, t)),
  );
}

function isReadVerb(permissionId: string): boolean {
  const meta = PERMISSIONS_BY_ID.get(permissionId);
  if (meta) return meta.is_read;
  // Fallback for permissions added between codegen runs: parse the verb.
  const verb = permissionId.split('.').pop() ?? '';
  return READ_VERBS.has(verb);
}

function isDestructive(permissionId: string): boolean {
  const meta = PERMISSIONS_BY_ID.get(permissionId);
  if (meta) return meta.is_destructive;
  // Fallback for permissions added between codegen runs.
  const verb = permissionId.split('.').pop() ?? '';
  return FALLBACK_DESTRUCTIVE_VERBS.has(verb);
}

function findMembership(
  memberships: readonly AccountGroupMembership[],
  scopeType: ScopeType,
  scopeId: string | null,
): AccountGroupMembership | undefined {
  return memberships.find(
    (m) => m.scope_type === scopeType && (m.scope_id ?? null) === (scopeId ?? null),
  );
}

function findOverride(
  rows: readonly AccountPermissionRow[],
  scopeType: ScopeType,
  scopeId: string | null,
  permissionId: string,
): AccountPermissionRow | undefined {
  return rows.find(
    (r) =>
      r.scope_type === scopeType &&
      (r.scope_id ?? null) === (scopeId ?? null) &&
      r.permission_id === permissionId,
  );
}

function resolveAtScope(
  ctx: PermissionContext,
  scopeType: ScopeType,
  scopeId: string | null,
  permissionId: string,
): { decision: Decision; reason: ResolveResult['reason']; group_id?: string } | null {
  const membership = findMembership(ctx.memberships, scopeType, scopeId);
  const override = findOverride(ctx.account_overrides, scopeType, scopeId, permissionId);

  if (!membership) {
    // No group at this scope — only an explicit override counts.
    if (override) {
      return { decision: override.granted ? 'allow' : 'deny', reason: scopeReasonForOverride(scopeType, false) };
    }
    return null;
  }

  if (membership.detached_at == null) {
    // Live: an explicit override (race window, BEFORE the trigger fires)
    // wins; otherwise read the group default.
    if (override) {
      return { decision: override.granted ? 'allow' : 'deny', reason: scopeReasonForOverride(scopeType, false) };
    }
    const granted = ctx.group_defaults.get(`${membership.group_id}:${permissionId}`);
    if (typeof granted === 'boolean') {
      return { decision: granted ? 'allow' : 'deny', reason: scopeReasonForGroup(scopeType), group_id: membership.group_id };
    }
    // Group has no default for this permission (e.g. a custom group with
    // a sparse default set). Fall through to next scope.
    return null;
  }

  // Detached: only account_permissions count.
  if (override) {
    return {
      decision: override.granted ? 'allow' : 'deny',
      reason: override.is_snapshot ? scopeReasonForSnapshot(scopeType) : scopeReasonForOverride(scopeType, true),
      group_id: membership.group_id,
    };
  }
  return null;
}

function scopeReasonForOverride(scope: ScopeType, _detached: boolean): ResolveResult['reason'] {
  if (scope === 'project') return 'project_override';
  if (scope === 'org') return 'org_override';
  return 'global_override';
}
function scopeReasonForGroup(scope: ScopeType): ResolveResult['reason'] {
  if (scope === 'project') return 'project_group_default';
  if (scope === 'org') return 'org_group_default';
  return 'global_group_default';
}
function scopeReasonForSnapshot(scope: ScopeType): ResolveResult['reason'] {
  if (scope === 'project') return 'project_snapshot';
  if (scope === 'org') return 'org_snapshot';
  return 'global_snapshot';
}

/**
 * The full 7-step resolver. Returns ALLOW/DENY plus a structured reason
 * usable for telemetry. Pure function over the supplied context; no I/O.
 */
export function resolve(
  ctx: PermissionContext,
  permissionId: string,
  scope: PermissionScope,
  options: ResolveOptions = {},
): ResolveResult {
  // 1. SuperUser short-circuit.
  if (ctx.subject.is_superuser) {
    return { decision: 'allow', reason: 'superuser_bypass' };
  }

  // 2. Always-permitted core.
  if (ALWAYS_PERMITTED.has(permissionId)) {
    return { decision: 'allow', reason: 'always_permitted_core' };
  }

  // 2.5. Helpdesk namespace short-circuit. The customer-portal auth model
  // is preserved; helpdesk.* actions resolve allow for any authenticated
  // session because helpdesk-api enforces visibility at its own layer.
  if (permissionId.startsWith(HELPDESK_NAMESPACE_PREFIX)) {
    return { decision: 'allow', reason: 'always_permitted_core' };
  }

  // 2.7. SuperUser-required check. Surfaces like /superuser/* and
  // /platform/orgs are marked requires_superuser=true in the catalog
  // (migration 0152). If the permission has that flag set AND the
  // caller is not a SuperUser, deny — no operator-defined group can
  // grant these regardless of the group's defaults. Without this, the
  // Owner builtin (which grants every permission) would let any org
  // owner reach platform admin surfaces under enforcement.
  const meta = PERMISSIONS_BY_ID.get(permissionId);
  if (meta?.requires_superuser) {
    return { decision: 'deny', reason: 'requires_superuser' };
  }

  // 3. API-key scope ceiling. Drives off the catalog's is_destructive
  // column (with a verb-set fallback) instead of a hardcoded list.
  const keyScope = ctx.subject.api_key_scope;
  if (keyScope != null) {
    if (keyScope === 'read' && !isReadVerb(permissionId)) {
      return { decision: 'deny', reason: 'api_key_ceiling_exceeded' };
    }
    if (keyScope === 'read_write' && isDestructive(permissionId)) {
      return { decision: 'deny', reason: 'api_key_ceiling_exceeded' };
    }
  }

  // 4. Agent policy gate (only for agent / service kinds).
  if (ctx.subject.kind === 'agent' || ctx.subject.kind === 'service') {
    const policy = ctx.agent_policy;
    if (!policy || !policy.enabled) {
      return { decision: 'deny', reason: 'agent_disabled' };
    }
    if (!agentPolicyCovers(policy.allowed_tools, permissionId, options.tool_name)) {
      return { decision: 'deny', reason: 'agent_tool_not_allowed' };
    }
  }

  // 5. Per-action resolution: project → org → global.
  if (scope.project_id) {
    const result = resolveAtScope(ctx, 'project', scope.project_id, permissionId);
    if (result) return { ...result };
  }
  if (scope.org_id) {
    const result = resolveAtScope(ctx, 'org', scope.org_id, permissionId);
    if (result) return { ...result };
  }
  const globalResult = resolveAtScope(ctx, 'global', null, permissionId);
  if (globalResult) return { ...globalResult };

  // 6. Implicit deny — the catalog row exists but no scope produced an
  // answer. Different reason from "permission not in catalog" so
  // telemetry can distinguish these.
  if (PERMISSIONS_BY_ID.has(permissionId)) {
    return { decision: 'deny', reason: 'implicit_deny' };
  }
  return { decision: 'deny', reason: 'permission_not_in_catalog' };
}

/** Convenience boolean form for hooks and quick checks. */
export function can(
  ctx: PermissionContext,
  permissionId: string,
  scope: PermissionScope,
  options: ResolveOptions = {},
): boolean {
  return resolve(ctx, permissionId, scope, options).decision === 'allow';
}
