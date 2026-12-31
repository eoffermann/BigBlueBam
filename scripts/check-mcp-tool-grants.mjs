#!/usr/bin/env node
//
// CI guard: an MCP tool's own permission id must grant what the REST routes
// it calls grant, no less for reads and no more for anything.
//
// The MCP gate (apps/mcp-server/src/lib/register-tool.ts,
// checkPermissionViaResolver) checks the tool's own permission id
// (TOOL_TO_PERMISSION), not the ids of the routes the tool calls, so the two
// records can drift apart. 0423_permissions_read_only_mcp_tools_match_their_routes.sql
// fixed the drift found when this guard was written.
//
// The script replays every migration (scripts/lib/permission-grants-model.mjs,
// no database needed), reads the REST permission ids each tool calls from
// REST_PERMISSION_TO_TOOLS in packages/permissions/src/generated/permissions.ts
// (derived from docs/reference/mcp-endpoint-mapping.md), and scans each
// tool handler's real HTTP calls (scripts/lib/mcp-tool-calls.mjs). It fails on:
//
//   1. under-grant: a read-only tool (every mapped route id is a catalog read,
//      the handler issues only GETs, the tool id is not destructive) whose id
//      denies a role that every mapped route id allows;
//   2. over-grant: a tool whose id grants a role that any route id it reaches
//      denies, counting both the mapped route ids and the route ids the
//      handler scan found (so a stricter route missing from the surface map
//      still fails);
//   3. write grant: a tool that writes (its handler issues a non-GET request,
//      its id is destructive, or a segment of its id is a write verb such as
//      create, update, delete, move or assign) whose id is granted to Viewer
//      or Guest.
//
// Out of scope: helpdesk.* tool ids (the resolver allows them; helpdesk-api
// enforces its own visibility), SuperUser-only and platform-level tool ids,
// the always-permitted core ids, and, for over-grant, route ids that are
// SuperUser-only (the resolver refuses every non-SuperUser on them whatever
// the tool id grants).
//
// Each check has an allowlist of { tool: { roles, reason } }. An entry that
// no longer matches a finding is stale and fails the check, so the lists
// only shrink.
//
// It also warns, without failing, about tools whose scanned calls reach
// route ids the surface map does not list for them, and about calls the scan
// could not resolve to a route (a variable path, or a client the scan does
// not know).
//
// Known limit of the scan: it reads only the code inside each tool's own
// registerTool(...) block. Calls made through helper functions defined
// elsewhere in the file (composite views, resolvers, fetchWithTimeout
// wrappers and the like) are not seen, so for those tools the over-grant and
// write checks fall back to the mapped route ids and the tool id itself. The
// tools whose block shows no HTTP call at all are listed as a warning.
//
// Usage: node scripts/check-mcp-tool-grants.mjs [--exclude <migration.sql>]... [--quiet]
//   --exclude  replay without the named migration (shows what it fixes)
//   --quiet    print the warning counts without the per-tool lists

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, isPlatformLevel, loadToolPermissions, replayMigrations } from './lib/permission-grants-model.mjs';
import { scanToolCalls } from './lib/mcp-tool-calls.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Check 1: tools that may refuse a role their routes' ids allow. */
export const UNDER_GRANT_ALLOWLIST = Object.freeze({
  dedupe_list_pending: {
    roles: ['viewer'],
    reason:
      'pending pairs include free-text reasons about entities the caller may not be able to see; needs a can_access filter first',
  },
});

const NOT_ENFORCED =
  'the route enforces no permission id (requireAuth only, readScopeAllowed), so the route id default is not applied ' +
  'and the route lets the role in, as the tool id does';
const SHADOW_ONLY =
  'the route gates the id with shadowOnly (logged, not enforced) and lets the role in, as the tool id does; ' +
  'the tool id grant is the self-care grant from 0158/0156';

/** Check 2: tools whose id may grant a role a mapped route id denies. */
export const OVER_GRANT_ALLOWLIST = Object.freeze({
  bench_query_ad_hoc: { roles: ['viewer'], reason: `POST /query/preview: ${NOT_ENFORCED}` },
  bench_query_widget: { roles: ['viewer'], reason: `POST /widgets/:id/query: ${NOT_ENFORCED}` },
  book_find_meeting_time_for_users: {
    roles: ['viewer'],
    reason: `POST /availability/meeting-time-mixed: ${NOT_ENFORCED}`,
  },
  beacon_query_delete: {
    roles: ['viewer'],
    reason:
      "DELETE /search/saved/:id gates beacon.search_saved.delete with shadowOnly and deletes only the caller's own " +
      'saved queries, so the route lets Viewers in, as the tool id does',
  },
  bench_summarize_dashboard: {
    roles: ['viewer'],
    reason: `found by the handler scan, POST /widgets/:id/query (bench.widget_query.create): ${NOT_ENFORCED}`,
  },
  can_access: { roles: ['viewer', 'guest'], reason: `POST /v1/visibility/can_access: ${SHADOW_ONLY}` },
  search_everything: {
    roles: ['viewer', 'guest'],
    reason:
      'found by the handler scan, POST /v1/visibility/can_access (bam.visibility_can_access.create) filters results: ' +
      'the route gates the id with shadowOnly and lets the role in, as the tool id (0156/0158 self-care) does',
  },
  expertise_for_topic: { roles: ['viewer'], reason: `POST /v1/expertise/for-topic: ${SHADOW_ONLY}` },
});

function grouped(groups) {
  const out = {};
  for (const { roles, reason, tools } of groups) {
    for (const tool of tools) {
      if (out[tool]) throw new Error(`write allowlist: ${tool} listed twice`);
      out[tool] = { roles, reason };
    }
  }
  return Object.freeze(out);
}

/** Check 3: tools that write and may still be granted to Viewer or Guest. */
export const WRITE_GRANT_ALLOWLIST = grouped([
  {
    roles: ['viewer'],
    reason:
      'Viewers comment, react and annotate (role model in scripts/build-permission-grants-delta.mjs: ' +
      '"viewer: reads, plus comments, reactions and personal read-state")',
    tools: [
      'beacon_comment_add', 'beacon_comment_delete', 'beacon_comment_edit',
      'bin_data_comment_create', 'brief_comment_add', 'brief_comment_delete', 'brief_comment_edit',
      'brief_comment_react', 'brief_comment_unreact', 'banter_react',
    ],
  },
  {
    roles: ['guest'],
    reason:
      "task comments: Guests comment on tasks in projects they were invited to (0156 guest set; the route's 'comment' " +
      'project level lets the guest org role in and refuses org viewers)',
    tools: ['add_comment'],
  },
  {
    roles: ['viewer'],
    reason: "personal read-state: marks only the caller's own feed or channel state",
    tools: ['banter_feed_dismiss', 'banter_feed_mark_seen', 'banter_mark_read'],
  },
  {
    roles: ['viewer'],
    reason:
      "deletes only the caller's own saved Beacon queries; DELETE /search/saved/:id lets Viewers in (shadowOnly), " +
      'so a Viewer keeps the clean-up of queries saved while a Member',
    tools: ['beacon_query_delete'],
  },
  {
    roles: ['viewer', 'guest'],
    reason: "personal self-care: the caller's own notifications, password, session and active org (0158)",
    tools: [
      'mark_all_notifications_read', 'mark_notification_read', 'mark_notifications_read',
      'change_my_password', 'logout', 'switch_active_org',
    ],
  },
  {
    roles: ['viewer'],
    reason: "personal self-care: the caller's own profile (0158)",
    tools: ['update_me'],
  },
  {
    roles: ['viewer'],
    reason: 'a POST that only reads or renders (search, query, export render) and changes nothing',
    tools: [
      'beacon_search', 'beacon_search_context', 'bench_query_ad_hoc', 'bench_query_widget',
      'bench_summarize_dashboard', 'bench_export_dashboard', 'blip_entry_query', 'blip_entry_tail',
      'board_export', 'book_find_meeting_time_for_users', 'expertise_for_topic',
    ],
  },
  {
    roles: ['viewer', 'guest'],
    reason: 'a POST that only reads: visibility checks and cross-app search filtered by can_access',
    tools: ['can_access', 'search_everything'],
  },
]);

/** A segment of the permission id that names a write. */
export const WRITE_VERBS = new Set([
  'create', 'update', 'delete', 'move', 'assign', 'unassign', 'add', 'remove', 'set', 'upsert', 'archive',
  'unarchive', 'close', 'reopen', 'start', 'complete', 'cancel', 'send', 'import', 'invite', 'approve', 'reject',
  'publish', 'unpublish', 'toggle', 'duplicate', 'log', 'submit', 'decide', 'revoke', 'rotate', 'reset', 'restore',
  'pause', 'resume', 'activate', 'deactivate', 'merge', 'link', 'unlink', 'transfer', 'finalize', 'void',
  'schedule', 'trigger', 'run', 'execute', 'enable', 'disable', 'clear', 'edit', 'rename', 'upload', 'grant',
  'lock', 'unlock', 'pin', 'unpin', 'join', 'leave', 'kick', 'reorder', 'reply', 'react', 'unreact', 'dismiss',
  'save', 'bulk_update', 'manage', 'suspend', 'record', 'post', 'mark', 'generate', 'register', 'configure',
]);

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

/** True when a segment of the id (resource or verb) names a write. */
export function idNamesWrite(id) {
  const [, resource, verb] = id.split('.');
  return WRITE_VERBS.has(verb) || WRITE_VERBS.has(resource);
}

function applyAllowlist(rows, allowlist) {
  const findings = [];
  const allowed = [];
  for (const row of rows) {
    if (allowlist[row.tool]?.roles?.includes(row.role)) allowed.push({ ...row, reason: allowlist[row.tool].reason });
    else findings.push(row);
  }
  const stale = [];
  for (const [tool, entry] of Object.entries(allowlist)) {
    for (const role of entry.roles ?? []) {
      if (!allowed.some((a) => a.tool === tool && a.role === role)) stale.push({ tool, role });
    }
  }
  return { findings, allowed, stale };
}

/**
 * Pure evaluation, for tests.
 *   toolToPermission  Map<tool, permission id>
 *   toolToRest        Map<tool, rest permission id[]>
 *   catalog           Map<id, { id, app, verb, is_read, is_destructive, requires_superuser, ... }>
 *   defaults          Record<role, Map<id, boolean>>
 *   toolCalls         Map<tool, { methods: Set, calls: [{ id }], unresolved: [] }> (optional)
 *   allowlists        { under, over, write } (optional; default the committed lists)
 */
export function evaluateMcpToolGrants({
  toolToPermission,
  toolToRest,
  catalog,
  defaults,
  toolCalls = new Map(),
  allowlists = {},
}) {
  const under = [];
  const over = [];
  const writes = [];
  const unmappedCalls = [];
  const unresolvedCalls = [];
  const noCallsSeen = [];
  let checked = 0;
  for (const [tool, id] of [...toolToPermission].sort()) {
    const p = catalog.get(id);
    if (!p || skipped(p)) continue;
    const rest = toolToRest.get(tool) ?? [];
    const scanned = toolCalls.get(tool);
    const nonGet = scanned ? [...scanned.methods].filter((m) => m !== 'GET').sort() : [];

    if (scanned) {
      const mapped = new Set(rest);
      const extra = [...new Set(scanned.calls.map((c) => c.id))].filter((r) => !mapped.has(r)).sort();
      if (extra.length) unmappedCalls.push({ tool, ids: extra });
      if (scanned.unresolved.length) unresolvedCalls.push({ tool, calls: scanned.unresolved });
      if (scanned.methods.size === 0 && scanned.calls.length === 0 && scanned.unresolved.length === 0) {
        noCallsSeen.push(tool);
      }
    }

    // 1. under-grant on read-only tools.
    const restMeta = rest.map((r) => catalog.get(r));
    const readOnly =
      rest.length > 0 &&
      !p.is_destructive &&
      nonGet.length === 0 &&
      restMeta.every((r) => r && r.is_read && !r.is_destructive);
    if (readOnly) {
      checked++;
      for (const role of ROLES) {
        if (defaults[role].get(id) === true) continue;
        if (!rest.every((r) => defaults[role].get(r) === true)) continue;
        under.push({ tool, id, role, rest });
      }
    }

    // 2. over-grant against any mapped route id or any route id the handler
    //    scan found, so a handler calling a stricter route the surface map
    //    does not list still fails.
    const reached = [...new Set([...rest, ...(scanned ? scanned.calls.map((c) => c.id) : [])])];
    const enforceable = reached.filter((r) => {
      const meta = catalog.get(r);
      return !(meta && isPlatformLevel(meta));
    });
    for (const role of ROLES) {
      if (defaults[role].get(id) !== true) continue;
      const denied = enforceable.filter((r) => defaults[role].get(r) !== true);
      if (denied.length) over.push({ tool, id, role, rest: denied });
    }

    // 3. writes granted to Viewer or Guest.
    const why = [];
    if (nonGet.length) why.push(`handler issues ${nonGet.join('/')}`);
    if (p.is_destructive) why.push('id is destructive');
    if (idNamesWrite(id)) why.push('id names a write');
    if (why.length) {
      for (const role of ['viewer', 'guest']) {
        if (defaults[role].get(id) === true) writes.push({ tool, id, role, why: why.join(', ') });
      }
    }
  }
  return {
    checked,
    under: applyAllowlist(under, allowlists.under ?? UNDER_GRANT_ALLOWLIST),
    over: applyAllowlist(over, allowlists.over ?? OVER_GRANT_ALLOWLIST),
    write: applyAllowlist(writes, allowlists.write ?? WRITE_GRANT_ALLOWLIST),
    unmappedCalls,
    unresolvedCalls,
    noCallsSeen,
  };
}

/**
 * Replay, scan and evaluate the repo. options.exclude replays without the
 * named migrations; options.mutateDefaults(defaults) may change the replayed
 * defaults in place before evaluation (tests use it to simulate a bad grant).
 */
export function checkMcpToolGrants(root = ROOT, options = {}) {
  const { state, problems, catalog } = replayMigrations(root, options);
  if (options.mutateDefaults) options.mutateDefaults(state.defaults);
  const result = evaluateMcpToolGrants({
    toolToPermission: loadToolPermissions(root),
    toolToRest: loadToolRestIds(root),
    catalog,
    defaults: state.defaults,
    toolCalls: scanToolCalls(root, catalog),
    allowlists: options.allowlists,
  });
  return { ...result, problems };
}

/** Every failure as a line of text. */
export function errorLines(result) {
  const errors = [];
  for (const p of result.problems ?? []) errors.push(`${p.file}: ${p.kind}: ${p.detail}`);
  for (const f of result.under.findings) {
    errors.push(`under-grant: ${f.tool} (${f.id}) denies ${f.role}, but every REST id it calls allows ${f.role}: ${f.rest.join(', ')}`);
  }
  for (const f of result.over.findings) {
    errors.push(`over-grant: ${f.tool} (${f.id}) grants ${f.role}, but REST ids it calls deny ${f.role}: ${f.rest.join(', ')}`);
  }
  for (const f of result.write.findings) {
    errors.push(`write grant: ${f.tool} (${f.id}) writes (${f.why}) and is granted to ${f.role}`);
  }
  for (const [name, part] of [['under-grant', result.under], ['over-grant', result.over], ['write grant', result.write]]) {
    for (const s of part.stale) errors.push(`${name} allowlist entry ${s.tool} / ${s.role} no longer matches a finding; remove it`);
  }
  return errors;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const exclude = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--exclude' && argv[i + 1]) exclude.push(argv[++i]);
  const quiet = argv.includes('--quiet');

  const t0 = Date.now();
  console.log('check-mcp-tool-grants: replaying migrations, scanning MCP tool handlers, comparing tool ids with REST route ids...');
  const result = checkMcpToolGrants(ROOT, { exclude });
  console.log(`  ${result.checked} read-only MCP tools with mapped REST routes checked for under-grants`);
  console.log(
    `  allowlisted: ${result.under.allowed.length} under-grant, ${result.over.allowed.length} over-grant, ` +
      `${result.write.allowed.length} write grant`,
  );

  console.log(`  warning: ${result.unmappedCalls.length} tools call REST routes the surface map does not list for them`);
  if (!quiet) for (const u of result.unmappedCalls) console.log(`    ${u.tool}: ${u.ids.join(', ')}`);
  console.log(`  warning: ${result.unresolvedCalls.length} tools have calls the scan could not resolve to a route`);
  if (!quiet) for (const u of result.unresolvedCalls) console.log(`    ${u.tool}: ${u.calls.join(' | ')}`);
  console.log(
    `  warning: ${result.noCallsSeen.length} tools show no HTTP call in their own block (they call through helpers ` +
      'defined elsewhere, or make none); the over-grant and write checks see only their mapped ids',
  );
  if (!quiet) for (const t of result.noCallsSeen) console.log(`    ${t}`);

  const errors = errorLines(result);
  if (errors.length) {
    console.error(`\n✗ ${errors.length} MCP tool grant problem(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    console.error("\n  Align the tool id's built-in defaults with its routes in a new migration");
    console.error('  (see 0423_permissions_read_only_mcp_tools_match_their_routes.sql), or, when the');
    console.error('  difference is deliberate, add the tool to the matching allowlist in');
    console.error('  scripts/check-mcp-tool-grants.mjs with the reason.');
    process.exit(1);
  }
  console.log(`✓ MCP tool ids grant what their REST routes grant (${Date.now() - t0} ms)`);
}
