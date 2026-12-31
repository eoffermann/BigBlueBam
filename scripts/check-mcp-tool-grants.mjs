#!/usr/bin/env node
//
// CI guard: a read-only MCP tool must not refuse a role that every REST
// route it calls lets in.
//
// The MCP gate (apps/mcp-server/src/lib/register-tool.ts,
// checkPermissionViaResolver) checks the tool's own permission id
// (TOOL_TO_PERMISSION), not the ids of the routes the tool calls. When the
// tool id's built-in default denies a role that every route id allows, the
// tool refuses callers the REST surface serves. This happened to 28 tools
// (fixed by 0423_permissions_read_only_mcp_tools_match_their_routes.sql).
//
// The script replays every migration (scripts/lib/permission-grants-model.mjs,
// no database needed) and, for every MCP tool:
//   - takes the REST permission ids the tool calls from
//     REST_PERMISSION_TO_TOOLS in packages/permissions/src/generated/permissions.ts
//     (derived from docs/reference/mcp-endpoint-mapping.md);
//   - treats the tool as read-only when it calls at least one route and every
//     route id is a catalog read (is_read, not destructive), and the tool id
//     is not destructive;
//   - skips helpdesk.* tool ids (the resolver allows them; helpdesk-api
//     enforces its own visibility), SuperUser-only and platform-level ids, and
//     the always-permitted core ids;
//   - fails when the tool id's built-in default denies a role that every one
//     of its route ids grants.
//
// A tool whose route also has a stricter check of its own (requireOrgRole,
// requireOrgAdmin, requireRunHistoryRole, a hand-written role check) may
// legitimately refuse that role: list it in ALLOWLIST with the roles and the
// reason. An allowlist entry that no longer matches a finding is stale and
// fails the check, so the list only shrinks.
//
// Usage: node scripts/check-mcp-tool-grants.mjs [--exclude <migration.sql>]...
//   --exclude  replay without the named migration (shows what it fixes)

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, isPlatformLevel, loadToolPermissions, replayMigrations } from './lib/permission-grants-model.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Tools that may refuse a role their routes' ids allow, because the route
 * refuses it with a check of its own. Shape: { tool: { roles: [...], reason } }.
 */
export const ALLOWLIST = Object.freeze({
  bam_list_member_projects: {
    roles: ['viewer'],
    reason:
      'GET /org/members/:userId/projects runs requireOrgAdmin (apps/api/src/routes/org.routes.ts), so the route refuses Viewers ' +
      'even though the route id bam.org_member_project.get grants them.',
  },
});

const ALWAYS_PERMITTED_IDS = new Set(['platform.system.get_info', 'platform.user.get_profile', 'agent.self.heartbeat']);

/** Tool name to the REST permission ids it calls, from REST_PERMISSION_TO_TOOLS. */
export function loadToolRestIds(root) {
  const text = readFileSync(join(root, 'packages', 'permissions', 'src', 'generated', 'permissions.ts'), 'utf8');
  const block = text.match(/REST_PERMISSION_TO_TOOLS[^=]*=\s*new Map\(\[([\s\S]*?)\]\);/);
  const out = new Map();
  if (!block) return out;
  for (const m of block[1].matchAll(/\[\s*"([^"]+)"\s*,\s*\[([^\]]*)\]\s*\]/g)) {
    for (const t of m[2].matchAll(/"([^"]+)"/g)) {
      if (!out.has(t[1])) out.set(t[1], []);
      out.get(t[1]).push(m[1]);
    }
  }
  return out;
}

/** True when the id is out of the guard's scope. */
function skipped(p) {
  return p.app === 'helpdesk' || isPlatformLevel(p) || ALWAYS_PERMITTED_IDS.has(p.id);
}

/**
 * Pure evaluation, for tests.
 *   toolToPermission  Map<tool, permission id>
 *   toolToRest        Map<tool, rest permission id[]>
 *   catalog           Map<id, { id, app, is_read, is_destructive, requires_superuser, ... }>
 *   defaults          Record<role, Map<id, boolean>>
 *   allowlist         { tool: { roles, reason } }
 * Returns { findings, allowed, stale, checked }.
 */
export function evaluateMcpToolGrants({ toolToPermission, toolToRest, catalog, defaults, allowlist = ALLOWLIST }) {
  const findings = [];
  const allowed = [];
  let checked = 0;
  for (const [tool, id] of [...toolToPermission].sort()) {
    const p = catalog.get(id);
    if (!p || skipped(p) || p.is_destructive) continue;
    const rest = toolToRest.get(tool) ?? [];
    if (rest.length === 0) continue;
    const restMeta = rest.map((r) => catalog.get(r));
    if (restMeta.some((r) => !r || !r.is_read || r.is_destructive)) continue;
    checked++;
    for (const role of ROLES) {
      if (defaults[role].get(id) === true) continue;
      if (!rest.every((r) => defaults[role].get(r) === true)) continue;
      const row = { tool, id, role, rest };
      if (allowlist[tool]?.roles?.includes(role)) allowed.push({ ...row, reason: allowlist[tool].reason });
      else findings.push(row);
    }
  }
  const stale = [];
  for (const [tool, entry] of Object.entries(allowlist)) {
    for (const role of entry.roles ?? []) {
      if (!allowed.some((a) => a.tool === tool && a.role === role)) stale.push({ tool, role });
    }
  }
  return { findings, allowed, stale, checked };
}

export function checkMcpToolGrants(root = ROOT, options = {}) {
  const { state, problems, catalog } = replayMigrations(root, options);
  const result = evaluateMcpToolGrants({
    toolToPermission: loadToolPermissions(root),
    toolToRest: loadToolRestIds(root),
    catalog,
    defaults: state.defaults,
    allowlist: options.allowlist ?? ALLOWLIST,
  });
  return { ...result, problems };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const exclude = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--exclude' && argv[i + 1]) exclude.push(argv[++i]);

  const t0 = Date.now();
  console.log('check-mcp-tool-grants: replaying migrations and comparing MCP tool ids with their REST route ids...');
  const { findings, allowed, stale, checked, problems } = checkMcpToolGrants(ROOT, { exclude });
  console.log(`  ${checked} read-only MCP tools with mapped REST routes checked`);
  for (const a of allowed) console.log(`  allowlisted: ${a.tool} (${a.id}) refuses ${a.role}: ${a.reason}`);

  const errors = [];
  for (const p of problems) errors.push(`${p.file}: ${p.kind}: ${p.detail}`);
  for (const f of findings) {
    errors.push(`${f.tool} (${f.id}) denies ${f.role}, but every REST id it calls allows ${f.role}: ${f.rest.join(', ')}`);
  }
  for (const s of stale) errors.push(`ALLOWLIST entry ${s.tool} / ${s.role} no longer matches a finding; remove it`);

  if (errors.length) {
    console.error(`\n✗ ${errors.length} MCP tool grant problem(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    console.error('\n  Align the tool id\'s built-in default with its routes in a new migration');
    console.error('  (see 0423_permissions_read_only_mcp_tools_match_their_routes.sql), or, when a');
    console.error('  route refuses the role with a check of its own, add the tool to ALLOWLIST');
    console.error('  in scripts/check-mcp-tool-grants.mjs with the reason.');
    process.exit(1);
  }
  console.log(`✓ read-only MCP tools grant what their routes grant (${Date.now() - t0} ms)`);
}
