#!/usr/bin/env node
// Read-route gate guard for the satellite APIs.
//
// One fact: every satellite read decides by the caller's permissions or org
// role, exactly as writes do, so the built-in role defaults (Guest gets
// nothing outside Bam, Viewer reads) hold on reads too. requireAuth alone
// only proves the caller is logged in, and shadowOnly(...) logs a decision
// without enforcing it.
//
// Scope: every route file under apps/<name>-api/src/routes/**, plus any file
// under apps/<name>-api/src that registers a WebSocket route. Bam (apps/api)
// is not a satellite, and helpdesk-api has its own agent gate, so both are
// out of scope.
//
// For every GET route (method GET, 'all', or a .route() whose methods include
// GET) and every WebSocket route, one of these must hold:
//   - an enforced requireCan(...) in the route's preHandler, onRequest or
//     preValidation (not shadowOnly). See ENFORCEMENT MODE below;
//   - requireOrgRole('<role>') with a role of viewer or higher, or one of the
//     app role gates in ROLE_GATES, in those same hook options, or in an
//     addHook('preHandler' | 'onRequest' | 'preValidation', ...) on the same
//     instance in the same plugin function as the route;
//   - requireInternalSecret, for service-to-service routes with no user
//     session: in the hook options, or as the handler's first statement
//     (`if (!(await requireInternalSecret(request, reply))) return;`);
//   - for a WebSocket route, a role or permission check in the handler that
//     closes the socket with 4003 (WS_CLOSE.NOT_A_MEMBER) when it fails, or
//     one of the shared socket helpers that does so (socketPermitted, or
//     checkPermission with wsRefusalForPermissionCheck);
//   - an annotation in the comment block directly above the route:
//       // read-gate: public <reason>   (public by token, public forms, health)
//       // read-gate: self <reason>     (returns only the caller's own data)
//
// Only the values of preHandler / onRequest / preValidation are read, and
// same-file identifiers named there are followed to their definitions. A
// gate named anywhere else in the options (config, schema, ...) does not
// count.
//
// A route on a Fastify instance whose path (or, for .route(), url or method)
// is not a string literal or a same-file constant cannot be checked, so it
// fails as unrecognized. It cannot be allowlisted.
//
// ENFORCEMENT MODE. requireCan blocks only when BBB_PERMISSIONS_ENFORCE is
// 'on' (packages/permissions/src/org-role.ts); production runs 'on', the
// docker-compose default is 'warn'. A route gated by requireCan alone is
// therefore gated in production and logged-only elsewhere. The guard counts
// it as gated, because the read permission id plus the role defaults is the
// rule, and prints how many routes depend on enforce mode. A route that must
// hold in every mode pairs requireCan with requireOrgRole, as the Blast,
// Bond, Beacon, Brief, Board, Bill, Book, Bay, Blank and Blueprint read
// routes do.
//
// Known looseness: the WebSocket in-handler credit needs a role or
// permission check and a 4003 close somewhere in the handler; it does not
// prove the check runs on connect rather than on a later message.
//
// scripts/read-gates-allowlist.json lists ungated routes another change is
// already fixing. An entry that no longer matches an ungated route is stale
// and fails the check, so the list only ever shrinks; --prune rewrites the
// file without the stale entries.
//
// Modes:
//   (default)  fail (exit 1) on any ungated route not in the allowlist, on an
//              unrecognized route, or on a stale allowlist entry.
//   --report   print every ungated and unrecognized route grouped by app,
//              ignoring the allowlist, and exit 0.
//   --prune    drop stale allowlist entries, then check as by default.

import { readdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ALLOWLIST_FILE = 'scripts/read-gates-allowlist.json';

/** Satellite API dirs not scanned, with the reason. */
export const EXCLUDED_APPS = {
  api: 'Bam itself, not a satellite',
  'helpdesk-api': 'has its own agent gate',
};

/** Org roles, lowest first, as packages/permissions/src/org-role.ts orders them. */
export const ORG_ROLES = ['guest', 'viewer', 'member', 'admin', 'owner'];
const MIN_READ_ROLE = ORG_ROLES.indexOf('viewer');

/**
 * Hand-written org-role gates that count like requireOrgRole, with the
 * lowest role each lets through. A gate whose lowest role is below viewer
 * does not count.
 */
export const ROLE_GATES = {
  requireRunHistoryRole: 'member',
};

/** Service-to-service credential checks: the caller is a peer service, not a user. */
export const INTERNAL_GATES = ['requireInternalSecret'];

const HOOK_KEYS = ['preHandler', 'onRequest', 'preValidation'];
const ENFORCED_CAN = /\brequireCan\s*\(/;
const SHADOW_OPTION = /\bshadowOnly\s*:\s*true\b/;
const ANNOTATION = /^\s*\/\/\s*read-gate:\s*(public|self)\b\s*(.*)$/;
const WS_DENY_CLOSE = /\b4003\b|NOT_A_MEMBER/;
// The shared socket helpers that check a permission and close with 4003 on
// a denial: socketPermitted (@bigbluebam/permissions) does both, and a
// fastify.checkPermission decision handed to wsRefusalForPermissionCheck
// (@bigbluebam/shared) yields the 4003 refusal the handler closes with.
const WS_PERMISSION_HELPER = /\bsocketPermitted\s*\(|\bcheckPermission\s*\([\s\S]*\bwsRefusalForPermissionCheck\s*\(/;
const IN_HANDLER_CAN = /\b(requireCan|canResolve|isOrgAdminOrOwner)\s*\(/;
const ROUTE_CALL = /\.\s*(get|post|put|patch|delete|all|route)\s*(?=[<(])/g;
const DEFAULT_INSTANCE_NAMES = ['fastify', 'app', 'server', 'instance'];
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'new']);

// ─── Source masking ─────────────────────────────────────────────────────

/**
 * Two same-length copies of the source: `code` has comments, strings,
 * template literals and regex literals blanked (quotes kept), so brackets in
 * it are real; `noComments` has only comments blanked.
 */
export function maskSource(src) {
  const code = src.split('');
  const noComments = src.split('');
  const blank = (arr, i) => {
    if (arr[i] !== '\n' && arr[i] !== '\r') arr[i] = ' ';
  };
  let i = 0;
  let lastSignificant = '';
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        blank(code, i);
        blank(noComments, i);
        i++;
      }
      continue;
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (; i < stop; i++) {
        blank(code, i);
        blank(noComments, i);
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') {
          blank(code, i);
          i++;
        }
        if (i < n) blank(code, i);
        i++;
      }
      i++;
      lastSignificant = q;
      continue;
    }
    if (c === '/' && (lastSignificant === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant))) {
      // Regex literal.
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') {
          blank(code, i);
          i++;
        } else if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) break;
        if (i < n) blank(code, i);
        i++;
      }
      i++;
      while (i < n && /[a-z]/i.test(src[i])) i++;
      lastSignificant = '/';
      continue;
    }
    if (!/\s/.test(c)) lastSignificant = c;
    i++;
  }
  return { code: code.join(''), noComments: noComments.join('') };
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };

let pairCache = { code: null, pair: null };

/**
 * For each bracket in masked code, the index of its partner (-1 when
 * unbalanced). Computed once per source in one pass.
 */
function bracketPairs(code) {
  if (pairCache.code === code) return pairCache.pair;
  const pair = new Int32Array(code.length).fill(-1);
  const stack = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (OPEN[c]) stack.push(i);
    else if (CLOSE[c]) {
      // A mismatched closer leaves everything still open unpaired.
      while (stack.length && code[stack[stack.length - 1]] !== CLOSE[c]) stack.pop();
      if (!stack.length) continue;
      const o = stack.pop();
      pair[o] = i;
      pair[i] = o;
    }
  }
  pairCache = { code, pair };
  return pair;
}

/** Index of the bracket closing the one at `start` in masked code, or -1. */
function matchClose(code, start) {
  return OPEN[code[start]] ? bracketPairs(code)[start] : -1;
}

/** Index of the bracket opening the one closing at `end` in masked code, or -1. */
function matchOpen(code, end) {
  return CLOSE[code[end]] ? bracketPairs(code)[end] : -1;
}

/** Skip a balanced generic `<...>` starting at `start`; returns the index after it. */
function skipGeneric(code, start) {
  let depth = 0;
  const limit = Math.min(code.length, start + 2000);
  for (let i = start; i < limit; i++) {
    const c = code[i];
    if (c === '<') depth++;
    else if (c === '>' && code[i - 1] !== '=') {
      depth--;
      if (depth === 0) return i + 1;
    } else if (c === '(' && depth === 0) return -1;
  }
  return -1;
}

/** Top-level comma-separated spans [from, to) between the brackets at open..close. */
function splitArgs(code, open, close) {
  const args = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = code[i];
    if (OPEN[c]) depth++;
    else if (CLOSE[c]) depth--;
    else if (c === ',' && depth === 0) {
      args.push([from, i]);
      from = i + 1;
    }
  }
  if (code.slice(from, close).trim() !== '') args.push([from, close]);
  return args;
}

/** A span with its surrounding whitespace removed. */
function trimSpan(code, [from, to]) {
  let a = from;
  let b = to;
  while (a < b && /\s/.test(code[a])) a++;
  while (b > a && /\s/.test(code[b - 1])) b--;
  return [a, b];
}

/** A function mapping a source index to its 1-based line number. */
function lineIndex(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/**
 * Map<name, { from, to, text }> for every `const|let|var <name> =` and
 * `function <name>(` in the file. An initializer runs to the `;` that ends
 * its statement (or the end of the enclosing block).
 */
function definitions(masked) {
  const defs = new Map();
  const { code, noComments } = masked;
  const re = /\b(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=(?!=)|function\s+([A-Za-z_$][\w$]*)\s*(?=[<(]))/g;
  for (const m of code.matchAll(re)) {
    const name = m[1] ?? m[2];
    if (defs.has(name)) continue;
    const from = m.index + m[0].length;
    let depth = 0;
    let i = from;
    for (; i < code.length; i++) {
      const c = code[i];
      if (OPEN[c]) depth++;
      else if (CLOSE[c]) {
        depth--;
        if (depth < 0) break;
        if (depth === 0 && m[2] && c === '}') {
          i++;
          break;
        }
      } else if (c === ';' && depth === 0) break;
    }
    defs.set(name, { from, to: i, text: noComments.slice(from, i) });
  }
  return defs;
}

/**
 * The string a path expression evaluates to: a string literal, a template
 * literal whose `${...}` parts are same-file constants, or a same-file
 * constant naming one of those. null when it cannot be resolved.
 */
function resolveString(text, defs, depth = 0) {
  if (depth > 4) return null;
  const t = text.trim().replace(/\s+as\s+const$/, '');
  const quoted = /^(['"])([^'"\\]*)\1$/.exec(t);
  if (quoted) return quoted[2];
  const tpl = /^`([^`\\]*)`$/.exec(t);
  if (tpl) {
    let failed = false;
    const out = tpl[1].replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (_, name) => {
      const def = defs.get(name);
      const v = def ? resolveString(def.text, defs, depth + 1) : null;
      if (v === null) failed = true;
      return v ?? '';
    });
    if (failed || out.includes('${')) return null;
    return out;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(t) && defs.has(t)) return resolveString(defs.get(t).text, defs, depth + 1);
  return null;
}

/** Method names in a .route() method value: a literal, an array of literals, or same-file constants. */
function resolveMethods(text, defs, depth = 0) {
  if (depth > 4) return null;
  const t = text.trim().replace(/\s+as\s+const$/, '');
  if (t.startsWith('[') && t.endsWith(']')) {
    const parts = t.slice(1, -1).split(',').map((p) => p.trim()).filter(Boolean);
    const out = [];
    for (const p of parts) {
      const v = resolveString(p, defs, depth + 1);
      if (v === null) return null;
      out.push(v.toUpperCase());
    }
    return out;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(t) && defs.has(t)) return resolveMethods(defs.get(t).text, defs, depth + 1);
  const v = resolveString(t, defs, depth + 1);
  return v === null ? null : [v.toUpperCase()];
}

const NOT_EXPANDED = new Set([
  'preHandler', 'onRequest', 'preValidation', 'config', 'schema', 'websocket', 'true', 'false',
  'async', 'await', 'request', 'reply', 'fastify', 'app', 'return', 'const', 'string',
]);

/** The text plus the definitions of same-file identifiers it names, a few levels deep. */
function expandIdentifiers(defs, text, depth = 3) {
  let out = text;
  let frontier = text;
  const seen = new Set();
  for (let level = 0; level < depth; level++) {
    let next = '';
    for (const m of frontier.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const name = m[1];
      if (seen.has(name) || NOT_EXPANDED.has(name) || !defs.has(name)) continue;
      seen.add(name);
      next += '\n' + defs.get(name).text;
    }
    if (!next) break;
    out += next;
    frontier = next;
  }
  return out;
}

/**
 * The text of the preHandler / onRequest / preValidation values of a route
 * options object (or a same-file constant holding one, or spreads of such),
 * with nothing else from the options.
 */
function hookValues(masked, defs, span, depth = 0) {
  if (depth > 4) return '';
  const { code, noComments } = masked;
  const [a, b] = trimSpan(code, span);
  if (a >= b) return '';
  if (code[a] === '{') {
    const close = matchClose(code, a);
    if (close === -1 || close >= b) return '';
    let out = '';
    for (const prop of splitArgs(code, a, close)) {
      const [pa, pb] = trimSpan(code, prop);
      const text = noComments.slice(pa, pb);
      const spread = /^\.\.\.\s*([A-Za-z_$][\w$]*)$/.exec(text);
      if (spread) {
        const def = defs.get(spread[1]);
        if (def) out += hookValues(masked, defs, [def.from, def.to], depth + 1);
        continue;
      }
      const keyed = /^(['"]?)([A-Za-z_$][\w$]*)\1\s*:/.exec(text);
      if (keyed) {
        if (HOOK_KEYS.includes(keyed[2])) out += '\n' + text.slice(keyed[0].length);
        continue;
      }
      if (HOOK_KEYS.includes(text)) {
        const def = defs.get(text);
        if (def) out += '\n' + def.text;
      }
    }
    return out;
  }
  const id = /^[A-Za-z_$][\w$]*$/.exec(code.slice(a, b));
  if (id && defs.has(id[0])) {
    const def = defs.get(id[0]);
    return hookValues(masked, defs, [def.from, def.to], depth + 1);
  }
  return '';
}

/** True when the text names a role gate whose lowest admitted role is viewer or higher. */
export function hasRoleGate(text) {
  for (const m of text.matchAll(/\brequireOrgRole\s*\(\s*(['"`])([A-Za-z]+)\1\s*\)/g)) {
    if (ORG_ROLES.indexOf(m[2]) >= MIN_READ_ROLE) return true;
  }
  for (const [name, lowest] of Object.entries(ROLE_GATES)) {
    if (ORG_ROLES.indexOf(lowest) >= MIN_READ_ROLE && new RegExp(`\\b${name}\\s*\\(`).test(text)) return true;
  }
  return false;
}

export function hasEnforcedCan(text) {
  return ENFORCED_CAN.test(text) && !SHADOW_OPTION.test(text);
}

function hasInternalGate(text) {
  return INTERNAL_GATES.some((g) => new RegExp(`\\b${g}\\b`).test(text));
}

/** True when the handler's first statement refuses a caller without the internal secret. */
function handlerStartsWithInternalGate(handlerText) {
  return INTERNAL_GATES.some((g) =>
    new RegExp(`^[^{]*\\{\\s*if\\s*\\(\\s*!\\s*\\(?\\s*await\\s+${g}\\s*\\(`).test(handlerText.trim()),
  );
}

/** A role or permission check a WebSocket handler can refuse a socket with. */
function hasHandlerCheck(text) {
  if (IN_HANDLER_CAN.test(text)) return true;
  for (const m of text.matchAll(/\bhasOrgRole\s*\([^()]*?,\s*(['"`])([A-Za-z]+)\1\s*\)/g)) {
    if (ORG_ROLES.indexOf(m[2]) >= MIN_READ_ROLE) return true;
  }
  return hasRoleGate(text);
}

// ─── Function scopes ────────────────────────────────────────────────────

/** First parameter name of a parameter list, or null (destructured, none). */
function firstParam(params) {
  const m = /^\s*([A-Za-z_$][\w$]*)/.exec(params);
  return m ? m[1] : null;
}

/** End index (exclusive) of an arrow function's expression body starting at `i`. */
function expressionEnd(code, i) {
  let depth = 0;
  for (; i < code.length; i++) {
    const c = code[i];
    if (OPEN[c]) depth++;
    else if (CLOSE[c]) {
      if (depth === 0) return i;
      depth--;
    } else if ((c === ',' || c === ';') && depth === 0) return i;
  }
  return i;
}

/**
 * Every function in the file: arrows, function expressions and declarations,
 * and method shorthands, as { start, end, param } where [start, end) is the
 * body and param is the first parameter's name.
 */
function functionScopes(code) {
  const scopes = [];
  for (const m of code.matchAll(/=>/g)) {
    let j = m.index - 1;
    while (j >= 0 && /\s/.test(code[j])) j--;
    let param = null;
    if (code[j] === ')') {
      const open = matchOpen(code, j);
      if (open === -1) continue;
      param = firstParam(code.slice(open + 1, j));
    } else {
      let k = j;
      while (k >= 0 && /[\w$]/.test(code[k])) k--;
      if (k === j) continue;
      param = code.slice(k + 1, j + 1);
    }
    let b = m.index + 2;
    while (b < code.length && /\s/.test(code[b])) b++;
    const end = code[b] === '{' ? matchClose(code, b) : expressionEnd(code, b);
    if (end === -1) continue;
    scopes.push({ start: b, end: end + 1, param });
  }
  const named = /\bfunction\b[\s*]*[A-Za-z_$]?[\w$]*\s*|\b([A-Za-z_$][\w$]*)\s*(?=\()/g;
  for (const m of code.matchAll(named)) {
    if (m[1] && KEYWORDS.has(m[1])) continue;
    let i = m.index + m[0].length;
    if (code[i] === '<') {
      i = skipGeneric(code, i);
      if (i === -1) continue;
    }
    if (code[i] !== '(') continue;
    const close = matchClose(code, i);
    if (close === -1) continue;
    let b = close + 1;
    if (m[1]) {
      // Method shorthand: `name(params) {` with only a return type between.
      const rest = /^\s*(?::[^{};=]*)?\{/.exec(code.slice(b, b + 300));
      if (!rest) continue;
      b += rest[0].length - 1;
    } else {
      b = code.indexOf('{', b);
      if (b === -1) continue;
    }
    const end = matchClose(code, b);
    if (end === -1) continue;
    scopes.push({ start: b, end: end + 1, param: firstParam(code.slice(i + 1, close)) });
  }
  return scopes;
}

/** The innermost function scope containing `index`, or null (module level). */
function scopeAt(scopes, index) {
  let best = null;
  for (const s of scopes) {
    if (s.start <= index && index < s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
  }
  return best;
}

/** The identifier right before the `.` at `dot`, or null. */
function receiverAt(code, dot) {
  let j = dot - 1;
  while (j >= 0 && /\s/.test(code[j])) j--;
  let k = j;
  while (k >= 0 && /[\w$]/.test(code[k])) k--;
  return k === j ? null : code.slice(k + 1, j + 1);
}

/**
 * Lifecycle hooks that gate routes: addHook('preHandler' | 'onRequest' |
 * 'preValidation', ...) called on the first parameter of its own plugin
 * function. Each covers the routes registered on that same instance directly
 * in that same function; a hook in a nested register scope never covers a
 * route outside it.
 */
function gatingHooks(masked, defs, scopes) {
  const out = [];
  const { code, noComments } = masked;
  for (const m of code.matchAll(/\.\s*addHook\s*\(/g)) {
    const receiver = receiverAt(code, m.index);
    const scope = scopeAt(scopes, m.index);
    if (!receiver || !scope || scope.param !== receiver) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(code, open);
    if (close === -1) continue;
    const args = splitArgs(code, open, close);
    if (args.length < 2) continue;
    const name = /^\s*(['"])(\w+)\1\s*$/.exec(noComments.slice(args[0][0], args[0][1]));
    if (!name || !HOOK_KEYS.includes(name[2])) continue;
    const text = expandIdentifiers(defs, noComments.slice(args[1][0], args[1][1]));
    if (hasEnforcedCan(text) || hasRoleGate(text) || hasInternalGate(text)) out.push({ scope, receiver, text });
  }
  return out;
}

/** The read-gate annotation in the comment block right above `line`, or null. */
function annotationAbove(lines, line) {
  for (let i = line - 2; i >= 0; i--) {
    const l = lines[i];
    if (!/^\s*\/\//.test(l)) break;
    const m = ANNOTATION.exec(l);
    if (m) return { kind: m[1], reason: m[2].trim() };
  }
  return null;
}

/**
 * Every route registration in one file's source, of any method, as the
 * guards read it (shared with scripts/check-route-role-floors.mjs):
 *   { methods, path, line, websocket, hookText, handlerText, hooks, note }
 * hookText is the route's preHandler / onRequest / preValidation values with
 * same-file identifiers expanded; handlerText the handler's source (a named
 * same-file handler is followed); hooks the gating addHook texts that cover
 * the route; note the annotation comment above it. A registration whose path
 * or method cannot be resolved comes back as { unresolved: true, verb, line,
 * onInstance, methods, websocketRoute, call }.
 */
export function parseRoutes(src) {
  const masked = maskSource(src);
  const { code, noComments } = masked;
  const lines = src.split(/\r?\n/);
  const lineOf = lineIndex(src);
  const defs = definitions(masked);
  const scopes = functionScopes(code);
  const hooks = gatingHooks(masked, defs, scopes);

  // Pass 1: every route-shaped call, with its receiver.
  const calls = [];
  for (const m of code.matchAll(ROUTE_CALL)) {
    const verb = m[1];
    let i = m.index + m[0].length;
    if (code[i] === '<') {
      i = skipGeneric(code, i);
      if (i === -1) continue;
      while (/\s/.test(code[i])) i++;
    }
    if (code[i] !== '(') continue;
    const close = matchClose(code, i);
    if (close === -1) continue;
    const args = splitArgs(code, i, close);
    if (args.length === 0) continue;
    calls.push({ verb, index: m.index, receiver: receiverAt(code, m.index), args });
  }

  // Instances: the usual names, parameters typed FastifyInstance, and any
  // receiver of a literal '/...' route.
  const instances = new Set(DEFAULT_INSTANCE_NAMES);
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*FastifyInstance\b/g)) instances.add(m[1]);
  for (const c of calls) {
    if (c.verb === 'route' || !c.receiver) continue;
    const p = resolveString(src.slice(c.args[0][0], c.args[0][1]), defs);
    if (p !== null && p.startsWith('/') && c.args.length >= 2) instances.add(c.receiver);
  }

  const out = [];
  for (const c of calls) {
    const onInstance = c.receiver !== null && instances.has(c.receiver);
    const line = lineOf(c.index);
    let methods;
    let path;
    let optionsSpan = null;
    let handlerText = '';
    if (c.verb === 'route') {
      if (!onInstance) continue;
      const [oa, ob] = trimSpan(code, c.args[0]);
      const obj = noComments.slice(oa, ob);
      const url = /\burl\s*:\s*([^,\n}]+)/.exec(obj);
      const method = /\bmethod\s*:\s*(\[[^\]]*\]|[^,\n}]+)/.exec(obj);
      methods = method ? resolveMethods(method[1], defs) : null;
      path = url ? resolveString(url[1], defs) : null;
      const websocketRoute = /\bwebsocket\s*:\s*true\b/.test(obj);
      if (code[oa] !== '{' || methods === null || path === null) {
        out.push({ unresolved: true, verb: c.verb, line, onInstance, methods, websocketRoute, call: unrecognized(c, line, noComments) });
        continue;
      }
      optionsSpan = [oa, ob];
      handlerText = obj;
    } else {
      if (c.args.length < 2) continue;
      path = resolveString(src.slice(c.args[0][0], c.args[0][1]), defs);
      if (path === null || !(path === '' || path.startsWith('/') || path === '*')) {
        out.push({ unresolved: true, verb: c.verb, line, onInstance, methods: null, websocketRoute: false, call: unrecognized(c, line, noComments) });
        continue;
      }
      if (!onInstance && !path.startsWith('/')) continue;
      methods = [c.verb === 'all' ? 'ALL' : c.verb.toUpperCase()];
      if (c.args.length >= 3) optionsSpan = c.args[1];
      const last = c.args[c.args.length - 1];
      handlerText = noComments.slice(last[0], last[1]);
      // A handler passed by name (fastify.get('/ws', opts, connectionHandler))
      // is read from its same-file definition. Only that one definition is
      // followed, not identifiers inside it.
      const named = handlerText.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(named) && defs.has(named)) handlerText = defs.get(named).text;
    }

    const optionsText = optionsSpan ? noComments.slice(optionsSpan[0], optionsSpan[1]) : '';
    const websocket =
      /\bwebsocket\s*:\s*true\b/.test(optionsText) ||
      (optionsSpan !== null && /^[A-Za-z_$][\w$]*$/.test(optionsText.trim()) &&
        /\bwebsocket\s*:\s*true\b/.test(defs.get(optionsText.trim())?.text ?? ''));
    const hookText = optionsSpan ? expandIdentifiers(defs, hookValues(masked, defs, optionsSpan)) : '';
    const scope = scopeAt(scopes, c.index);
    const covering = hooks.filter((h) => h.scope === scope && h.receiver === c.receiver).map((h) => h.text);
    out.push({
      methods,
      path,
      line,
      websocket,
      hookText,
      handlerText,
      // The handler with the same-file helpers it calls, a few levels deep.
      handlerExpanded: expandIdentifiers(defs, handlerText),
      hooks: covering,
      note: annotationAbove(lines, line),
      commentAbove: commentBlockAbove(lines, line),
    });
  }
  return out;
}

/** The `//` comment lines directly above `line` (nearest last). */
function commentBlockAbove(lines, line) {
  const block = [];
  for (let i = line - 2; i >= 0; i--) {
    if (!/^\s*\/\//.test(lines[i])) break;
    block.unshift(lines[i]);
  }
  return block;
}

/**
 * Every GET and WebSocket route registered in one file's source, with how
 * (or whether) it is gated. A registration on a Fastify instance whose path
 * or method cannot be resolved comes back with unrecognized: true.
 */
export function scanSource(src) {
  const routes = [];
  for (const r of parseRoutes(src)) {
    if (r.unresolved) {
      if (r.verb === 'route') {
        // Not checkable. Skip only when the method is known and is a write.
        if (r.methods && !r.methods.includes('GET') && !r.methods.includes('ALL') && !r.websocketRoute) continue;
        routes.push(r.call);
      } else if (r.onInstance && (r.verb === 'get' || r.verb === 'all')) {
        routes.push(r.call);
      }
      continue;
    }
    const { methods, path, line, websocket, hookText, handlerText } = r;
    const isRead = methods.includes('GET') || methods.includes('ALL');
    if (!isRead && !websocket) continue;
    const hookCovered = r.hooks.length > 0;

    // A role gate is reported first: it holds in every enforcement mode,
    // while 'requireCan' means requireCan alone (blocks only when enforce
    // is on).
    let gate = null;
    if (hasRoleGate(hookText)) gate = 'role';
    else if (hasEnforcedCan(hookText)) gate = 'requireCan';
    else if (hasInternalGate(hookText) || handlerStartsWithInternalGate(handlerText)) gate = 'internal';
    else if (hookCovered) gate = 'file-hook';
    else if (websocket && hasHandlerCheck(handlerText) && WS_DENY_CLOSE.test(handlerText)) gate = 'ws-handler';
    else if (websocket && WS_PERMISSION_HELPER.test(handlerText)) gate = 'ws-handler';
    const note = r.note;
    let annotation = null;
    if (note) {
      if (!note.reason) annotation = { kind: note.kind, reason: '', invalid: 'annotation has no reason' };
      else annotation = note;
    }
    if (!gate && annotation && !annotation.invalid) gate = `annotated:${annotation.kind}`;

    routes.push({
      method: websocket ? 'WS' : methods.includes('GET') ? 'GET' : 'ALL',
      path,
      line,
      gate,
      annotation,
    });
  }
  return routes;
}

function unrecognized(call, line, noComments) {
  const first = noComments.slice(call.args[0][0], call.args[0][1]).trim().replace(/\s+/g, ' ');
  return {
    method: call.verb === 'route' ? 'ROUTE' : call.verb.toUpperCase(),
    path: `<unresolved ${first.length > 60 ? first.slice(0, 57) + '...' : first}>`,
    line,
    gate: null,
    annotation: null,
    unrecognized: true,
  };
}

// ─── File discovery ─────────────────────────────────────────────────────

function* sourceFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (['node_modules', 'dist', 'test', '__tests__'].includes(entry)) continue;
      yield* sourceFiles(p);
    } else if (/\.(ts|mts|js|mjs)$/.test(entry) && !/\.(test|spec)\./.test(entry) && !entry.endsWith('.d.ts')) {
      yield p;
    }
  }
}

/** The satellite files in scope: every routes/** file, plus any src file with a WebSocket route. */
export function findRouteFiles(root) {
  const out = [];
  const appsDir = join(root, 'apps');
  for (const app of readdirSync(appsDir).sort()) {
    if (!app.endsWith('-api') || EXCLUDED_APPS[app]) continue;
    const src = join(appsDir, app, 'src');
    const routesDir = join(src, 'routes');
    for (const file of sourceFiles(src)) {
      const inRoutes = file.startsWith(routesDir + (file.includes('\\') ? '\\' : '/'));
      if (inRoutes || /\bwebsocket\s*:\s*true\b/.test(readFileSync(file, 'utf8'))) {
        out.push({ app, file });
      }
    }
  }
  return out;
}

/** Every in-scope GET/WS route in the repo at `root`. */
export function scanRepo(root) {
  const all = [];
  for (const { app, file } of findRouteFiles(root)) {
    const rel = relative(root, file).replace(/\\/g, '/');
    for (const r of scanSource(readFileSync(file, 'utf8'))) {
      all.push({ app, file: rel, ...r });
    }
  }
  return all;
}

// ─── Allowlist ──────────────────────────────────────────────────────────

export function routeKey(r) {
  return `${r.file} ${r.method} ${r.path}`;
}

export function loadAllowlist(root) {
  const p = join(root, ALLOWLIST_FILE);
  if (!existsSync(p)) return { entries: [] };
  return JSON.parse(readFileSync(p, 'utf8'));
}

/**
 * Splits ungated routes into allowed and failing, and finds allowlist
 * entries that match no ungated route (stale) or have no reason. Routes the
 * scanner could not resolve are never allowed.
 */
export function evaluate(routes, allowlist) {
  const unresolved = routes.filter((r) => r.unrecognized);
  const ungated = routes.filter((r) => !r.gate && !r.unrecognized);
  const invalidNotes = routes.filter((r) => r.annotation?.invalid);
  const entries = allowlist.entries ?? [];
  const allowed = new Map(entries.map((e) => [routeKey(e), e]));
  const ungatedKeys = new Set(ungated.map(routeKey));
  const failing = ungated.filter((r) => !allowed.has(routeKey(r)));
  const stale = entries.filter((e) => !ungatedKeys.has(routeKey(e)));
  const unexplained = entries.filter((e) => typeof e.reason !== 'string' || e.reason.trim() === '');
  return { ungated, failing, stale, unexplained, invalidNotes, unresolved };
}

function groupByApp(routes) {
  const by = new Map();
  for (const r of routes) {
    if (!by.has(r.app)) by.set(r.app, []);
    by.get(r.app).push(r);
  }
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function printGrouped(routes, out) {
  for (const [app, list] of groupByApp(routes)) {
    out(`  ${app} (${list.length})`);
    for (const r of list) out(`    ${r.method.padEnd(4)} ${r.path}  ${r.file}:${r.line}`);
  }
}

function main() {
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
  const report = process.argv.includes('--report');
  const prune = process.argv.includes('--prune');

  log('check-read-gates: scanning satellite route files');
  const routes = scanRepo(REPO);
  const gated = routes.filter((r) => r.gate);
  log(`check-read-gates: ${routes.length} GET/WebSocket routes, ${gated.length} gated or annotated`);

  if (report) {
    const ungated = routes.filter((r) => !r.gate && !r.unrecognized);
    const unresolved = routes.filter((r) => r.unrecognized);
    console.log(`check-read-gates (report): ${ungated.length} ungated route(s) by app:`);
    printGrouped(ungated, console.log);
    if (unresolved.length) {
      console.log(`check-read-gates (report): ${unresolved.length} unrecognized route registration(s):`);
      printGrouped(unresolved, console.log);
    }
    process.exit(0);
  }

  let allowlist = loadAllowlist(REPO);
  let result = evaluate(routes, allowlist);
  if (prune && result.stale.length) {
    const staleKeys = new Set(result.stale.map(routeKey));
    allowlist = { ...allowlist, entries: allowlist.entries.filter((e) => !staleKeys.has(routeKey(e))) };
    writeFileSync(join(REPO, ALLOWLIST_FILE), JSON.stringify(allowlist, null, 2) + '\n');
    log(`check-read-gates: pruned ${result.stale.length} stale allowlist entr${result.stale.length === 1 ? 'y' : 'ies'}`);
    result = evaluate(routes, allowlist);
  }

  const problems =
    result.failing.length + result.stale.length + result.unexplained.length + result.invalidNotes.length +
    result.unresolved.length;
  if (problems) {
    if (result.failing.length) {
      console.error(`check-read-gates: ${result.failing.length} read route(s) check only that the caller is logged in:`);
      printGrouped(result.failing, console.error);
      console.error(
        "Fix: add an enforced fastify.requireCan('<app>.<resource>.<verb>') (the catalog's read id) or " +
          "requireOrgRole('viewer') (or higher) to the route's preHandler. A route that is public by token or " +
          "returns only the caller's own data gets '// read-gate: public <reason>' or '// read-gate: self <reason>' " +
          'on the line above it.',
      );
    }
    if (result.unresolved.length) {
      console.error(
        `check-read-gates: ${result.unresolved.length} route registration(s) the guard cannot read (path or method is not a literal or same-file constant):`,
      );
      printGrouped(result.unresolved, console.error);
      console.error('Fix: register the route with a string-literal path (or a same-file const) and a literal method.');
    }
    if (result.stale.length) {
      console.error(`check-read-gates: ${result.stale.length} allowlist entr${result.stale.length === 1 ? 'y is' : 'ies are'} stale (route now gated or gone):`);
      for (const e of result.stale) console.error(`    ${routeKey(e)}`);
      console.error(`Fix: remove them from ${ALLOWLIST_FILE} (node scripts/check-read-gates.mjs --prune).`);
    }
    for (const e of result.unexplained) console.error(`check-read-gates: allowlist entry has no reason: ${routeKey(e)}`);
    for (const r of result.invalidNotes) {
      console.error(`check-read-gates: read-gate annotation needs a reason: ${r.file}:${r.line}`);
    }
    process.exit(1);
  }
  const allowed = result.ungated.length;
  const canOnly = routes.filter((r) => r.gate === 'requireCan').length;
  console.log(
    `check-read-gates: OK (${routes.length} routes; ${gated.length} gated or annotated; ${allowed} on the allowlist)`,
  );
  console.log(
    `check-read-gates: ${canOnly} route(s) are gated by requireCan alone, which blocks only with ` +
      "BBB_PERMISSIONS_ENFORCE=on (production); pair it with requireOrgRole to hold in every mode.",
  );
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
