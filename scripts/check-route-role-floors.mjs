#!/usr/bin/env node
// Role-floor guard for the write routes of every *-api app.
//
// One fact: requireCan refuses only when BBB_PERMISSIONS_ENFORCE is 'on'
// (production); the docker-compose default is 'warn', where it only logs,
// and requireScope looks only at an API key's scope (a browser session has
// none). A write gated by those alone is open to any logged-in caller,
// guests included, outside production. Every such write must also carry a
// check on the caller's org role that holds in every mode.
//
// Scope: every route file under apps/<name>-api/src/routes/** (Bam itself,
// apps/api, is not a *-api app and is not scanned). Route registrations are
// read by the same parser check-read-gates.mjs uses (parseRoutes).
//
// A route is checked when it has a method other than GET/HEAD, is not a
// WebSocket route, and its preHandler / onRequest / preValidation (or a
// gating addHook on the same instance) names requireCan(...), shadowOnly(...)
// or requireScope(...). It passes when one of these holds:
//   - requireOrgRole('<role>') with viewer or higher, or requireOrgAdmin, in
//     those hooks or in a covering addHook;
//   - a guard in ROLE_GUARDS below (each checks the caller's org role, or an
//     equivalent role, itself), in those same places;
//   - requireInternalSecret (a peer service, not a user, is the caller);
//   - a role check in the handler or a same-file helper it calls:
//     isOrgAdmin / isOrgAdminOrOwner / isOrgAdminRole(...), hasOrgRole(...),
//     requireOrgRole(...), a comparison of `.role` with an org role name,
//     or a SuperUser test;
//   - an entry in scripts/route-role-floors-allowlist.json with a reason.
//
// Known looseness: a role check anywhere in the handler counts; the guard
// does not prove it runs before the write. A same-file helper is followed
// a few levels deep, so a role comparison in a helper the handler calls for
// another purpose also counts. Comments are ignored but string literals are
// read (role names are compared as strings), so a gate name spelled inside
// a string would count.
//
// An allowlist entry that no longer matches a failing route is stale and
// fails the check, so the list only shrinks; --prune drops stale entries.
//
// Modes:
//   (default)  exit 1 on a failing route not on the allowlist, a stale
//              entry, or an entry with no reason.
//   --report   print every failing route by app, ignoring the allowlist.
//   --prune    drop stale allowlist entries, then check as by default.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORG_ROLES, ROLE_GATES, INTERNAL_GATES, parseRoutes } from './check-read-gates.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ALLOWLIST_FILE = 'scripts/route-role-floors-allowlist.json';

/**
 * Guards that check the caller's role themselves, with what each checks.
 * A guard listed here counts like requireOrgRole. The edit-access guards
 * admit an org admin or owner, the item's creator or owner, or a caller
 * given an explicit edit grant on the item; a guest gets none of those by
 * role alone.
 */
export const ROLE_GUARDS = {
  requireOrgAdmin: 'org admin or owner',
  requireGoalEditAccess: 'Bearing: org admin or owner, or the goal creator or owner',
  requireAutomationAuthor: 'Bolt: org admin or owner, or the automation author',
  requireAutomationEditAccess: 'Bolt: org admin or owner, or the automation author',
  requireBoardEditAccess: 'Board: org admin or owner, the creator, or an edit collaborator',
  requireDocumentEditAccess: 'Brief: org admin or owner, the creator, or an edit collaborator',
  requireBeaconEditAccess: 'Beacon: org admin or owner, or the owner or creator (inside the project gate)',
  requireHelpdeskAdmin: 'Helpdesk: helpdesk admin role',
  requireChannelAdmin: 'Banter: channel admin or owner role',
  requireChannelOwner: 'Banter: channel owner role',
  ...Object.fromEntries(Object.entries(ROLE_GATES).map(([name, lowest]) => [name, `org ${lowest} or higher`])),
};

const MIN_ROLE = ORG_ROLES.indexOf('viewer');
const PERMISSION_GATE = /\b(requireCan|shadowOnly|requireScope)\s*\(/;
const ORG_ROLE_GATE = /\brequireOrgRole\s*\(\s*(['"`])([A-Za-z]+)\1\s*\)/g;
// The caller's org role as the auth plugins set it (request.user.role), read
// directly or through a local alias of request.user. A channel or project
// membership's .role is not the org role and does not count.
const USER_ROLE = String.raw`\b(?:request\.user|req\.user|user|caller|actor|u|me)!?\??\.role\b`;
const ROLE_NAME = String.raw`['"\`](?:owner|admin|member|viewer|guest)['"\`]`;
const HANDLER_ROLE_CHECKS = [
  /\bisOrgAdmin(?:OrOwner|Role)?\s*\(/,
  /\bhasOrgRole\s*\(/,
  /\brequireOrgRole\s*\(/,
  new RegExp(`${USER_ROLE}\\s*[!=]==?\\s*${ROLE_NAME}`),
  new RegExp(`${ROLE_NAME}\\s*[!=]==?\\s*${USER_ROLE}`),
  new RegExp(`\\]\\s*\\.includes\\s*\\(\\s*${USER_ROLE}\\s*(?:as\\s+[\\w$]+\\s*)?\\)`),
  /!\s*[\w$.?!]*\bis_superuser\b/,
  /\bis_superuser\s*(?:!==|===)\s*true\b/,
];

/** True when the hook text names a role floor or a listed role guard. */
export function hasRoleFloor(text) {
  for (const m of text.matchAll(ORG_ROLE_GATE)) {
    if (ORG_ROLES.indexOf(m[2]) >= MIN_ROLE) return true;
  }
  // A guard counts called (requireX()) or passed by name (requireX).
  return Object.keys(ROLE_GUARDS).some((name) => new RegExp(`\\b${name}\\b`).test(text));
}

function hasInternalGate(text) {
  return INTERNAL_GATES.some((g) => new RegExp(`\\b${g}\\b`).test(text));
}

/** True when the handler (or a same-file helper it calls) checks the caller's role. */
export function hasHandlerRoleCheck(text) {
  return HANDLER_ROLE_CHECKS.some((re) => re.test(text));
}

/**
 * Every checked write route in one file's source, as
 * { method, path, line, guard } with guard null when it fails.
 */
export function scanSource(src) {
  const out = [];
  for (const r of parseRoutes(src)) {
    if (r.unresolved || r.websocket) continue;
    const writes = r.methods.filter((m) => m !== 'GET' && m !== 'HEAD');
    if (writes.length === 0) continue;
    const gates = [r.hookText, ...r.hooks].join('\n');
    if (!PERMISSION_GATE.test(gates)) continue;
    let guard = null;
    if (hasRoleFloor(gates)) guard = 'role';
    else if (hasInternalGate(gates)) guard = 'internal';
    else if (hasHandlerRoleCheck(r.handlerExpanded)) guard = 'handler';
    out.push({ method: writes.join(','), path: r.path, line: r.line, guard });
  }
  return out;
}

function* routeFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (['node_modules', 'dist', 'test', '__tests__'].includes(entry)) continue;
      yield* routeFiles(p);
    } else if (/\.(ts|mts|js|mjs)$/.test(entry) && !/\.(test|spec)\./.test(entry) && !entry.endsWith('.d.ts')) {
      yield p;
    }
  }
}

/** Every checked write route in the repo at `root`. */
export function scanRepo(root) {
  const all = [];
  const appsDir = join(root, 'apps');
  for (const app of readdirSync(appsDir).sort()) {
    if (!app.endsWith('-api')) continue;
    for (const file of routeFiles(join(appsDir, app, 'src', 'routes'))) {
      const rel = relative(root, file).replace(/\\/g, '/');
      for (const r of scanSource(readFileSync(file, 'utf8'))) all.push({ app, file: rel, ...r });
    }
  }
  return all;
}

export function routeKey(r) {
  return `${r.file} ${r.method} ${r.path}`;
}

export function loadAllowlist(root) {
  const p = join(root, ALLOWLIST_FILE);
  if (!existsSync(p)) return { entries: [] };
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** Splits failing routes into allowed and not, and finds stale or unexplained entries. */
export function evaluate(routes, allowlist) {
  const ungated = routes.filter((r) => !r.guard);
  const entries = allowlist.entries ?? [];
  const allowed = new Set(entries.map(routeKey));
  const ungatedKeys = new Set(ungated.map(routeKey));
  return {
    ungated,
    failing: ungated.filter((r) => !allowed.has(routeKey(r))),
    stale: entries.filter((e) => !ungatedKeys.has(routeKey(e))),
    unexplained: entries.filter((e) => typeof e.reason !== 'string' || e.reason.trim() === ''),
  };
}

function printGrouped(routes, out) {
  const by = new Map();
  for (const r of routes) {
    if (!by.has(r.app)) by.set(r.app, []);
    by.get(r.app).push(r);
  }
  for (const [app, list] of [...by.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out(`  ${app} (${list.length})`);
    for (const r of list) out(`    ${r.method.padEnd(6)} ${r.path}  ${r.file}:${r.line}`);
  }
}

function main() {
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
  const report = process.argv.includes('--report');
  const prune = process.argv.includes('--prune');

  log('check-route-role-floors: scanning *-api route files');
  const routes = scanRepo(REPO);
  const counts = { role: 0, internal: 0, handler: 0 };
  for (const r of routes) if (r.guard) counts[r.guard] += 1;
  log(
    `check-route-role-floors: ${routes.length} write route(s) gated by requireCan/shadowOnly/requireScope; ` +
      `${counts.role} with a role floor, ${counts.handler} with a handler role check, ${counts.internal} internal`,
  );

  if (report) {
    const ungated = routes.filter((r) => !r.guard);
    console.log(`check-route-role-floors (report): ${ungated.length} write route(s) without a role floor:`);
    printGrouped(ungated, console.log);
    process.exit(0);
  }

  let allowlist = loadAllowlist(REPO);
  let result = evaluate(routes, allowlist);
  if (prune && result.stale.length) {
    const staleKeys = new Set(result.stale.map(routeKey));
    allowlist = { ...allowlist, entries: allowlist.entries.filter((e) => !staleKeys.has(routeKey(e))) };
    writeFileSync(join(REPO, ALLOWLIST_FILE), JSON.stringify(allowlist, null, 2) + '\n');
    log(`check-route-role-floors: pruned ${result.stale.length} stale allowlist entr${result.stale.length === 1 ? 'y' : 'ies'}`);
    result = evaluate(routes, allowlist);
  }

  const problems = result.failing.length + result.stale.length + result.unexplained.length;
  if (problems) {
    if (result.failing.length) {
      console.error(
        `check-route-role-floors: ${result.failing.length} write route(s) are gated only by requireCan/shadowOnly/requireScope, which do not refuse outside BBB_PERMISSIONS_ENFORCE=on:`,
      );
      printGrouped(result.failing, console.error);
      console.error(
        "Fix: add requireOrgRole('<lowest role the defaults grant the id>') to the route's preHandler, next to " +
          `requireCan, or check the role in the handler; or list the route in ${ALLOWLIST_FILE} with a reason.`,
      );
    }
    if (result.stale.length) {
      console.error(
        `check-route-role-floors: ${result.stale.length} allowlist entr${result.stale.length === 1 ? 'y is' : 'ies are'} stale (route now has a floor or is gone):`,
      );
      for (const e of result.stale) console.error(`    ${routeKey(e)}`);
      console.error(`Fix: remove them from ${ALLOWLIST_FILE} (node scripts/check-route-role-floors.mjs --prune).`);
    }
    for (const e of result.unexplained) console.error(`check-route-role-floors: allowlist entry has no reason: ${routeKey(e)}`);
    process.exit(1);
  }
  console.log(
    `check-route-role-floors: OK (${routes.length} write routes; ${routes.length - result.ungated.length} with a role check; ${result.ungated.length} on the allowlist)`,
  );
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
