#!/usr/bin/env node
// Public-edge guard for service-to-service routes.
//
// One fact: a route that only peer services call (an internal-only route)
// is never served by the public nginx. Peer services reach each other on the
// internal network (the *_INTERNAL_URL keys, Docker hostnames, Railway
// private DNS). The public nginx proxies whole prefixes such as /book/api/
// to a service, so without a deny block every internal route of that service
// would answer at https://DOMAIN/book/api/v1/internal/..., held back only by
// the shared internal secret.
//
// A route is internal-only when its full service path (Fastify register
// prefixes included) has an `internal` segment, or when its preHandler (or
// the first statement of its handler, or a file-level addHook) is an
// internal-secret gate (require...Internal... / require...Service...). Raw
// node:http routes outside Fastify are listed in DECLARED_INTERNAL_ROUTES.
//
// Some routes under /internal are public on purpose: the SPAs call them with
// a session. They are listed in PUBLIC_INTERNAL_ROUTES with the reason, and
// the guard checks the opposite way for them: each must still reach its
// service through every nginx config. An entry that matches no route, or
// whose route is gated by the internal secret, fails the check.
//
// For each nginx config the guard reads every location that proxies to a
// service, maps each internal-only route to the public URI it would have, and
// runs nginx's own location selection (exact, then longest prefix, ^~ stops,
// then regex in order, then the longest prefix) on that URI. The route fails
// when the selected location proxies to the same service. A deny location
// must cover every value of a path parameter: a prefix deny must end before
// the first parameter, and an exact deny only covers a route with none.
//
// Configs: infra/nginx/nginx.conf, nginx-with-site.conf, nginx.railway.conf
// (generated from nginx-with-site.conf by scripts/gen-railway-configs.mjs).
//
// Known limits (a route these miss is not checked, so keep to the shapes the
// guard reads):
//   - Only `<x>.register(<importedPlugin>, { prefix })` chains from server.ts
//     are followed. An inline plugin (`register(async (app) => ..., { prefix })`)
//     is not: its routes get the file's prefix, and a route registered on a
//     receiver other than fastify / app / server / instance or a parameter
//     typed FastifyInstance is not seen at all.
//   - A gate counts only in preHandler / onRequest / preValidation, a
//     file-level addHook, or a handler whose first statement is
//     `if (!(await require...(request, reply))) return;`. A secret check
//     written further inside a handler body is not detected, so such a route
//     is classed internal-only only when its path has an `internal` segment.
//   - Locations with a regex pattern that proxy_pass are skipped when mapping
//     a route to its public URI (their URI mapping cannot be inverted); they
//     still take part in location selection.
//
// Modes:
//   (default)  exit 1 on any exposed internal-only route, any public route
//              that no longer reaches its service, or a stale list entry.
//   --report   also print every internal-only and public /internal route
//              with its public path and decision in each config.

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSource } from './check-read-gates.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const NGINX_CONFIGS = [
  'infra/nginx/nginx.conf',
  'infra/nginx/nginx-with-site.conf',
  'infra/nginx/nginx.railway.conf',
];

/**
 * Routes under an /internal path that browsers call through nginx with a
 * session. Key: `<app> <METHOD> <service path>`.
 */
export const PUBLIC_INTERNAL_ROUTES = {
  'api GET /internal/helpdesk/queue':
    'Bam SPA helpdesk queue page; requireAuth + requireHelpdeskAgent',
  'api GET /internal/helpdesk/tickets/:id':
    'Bam SPA task drawer Helpdesk tab; requireAuth + requireHelpdeskAgent',
  'api POST /internal/helpdesk/tickets/:id/messages':
    'Bam SPA task drawer Helpdesk tab replies; requireAuth + requireHelpdeskAgent',
  'api POST /internal/system-errors/record-browser':
    'SystemErrorReporter in every SPA (@bigbluebam/bureau-client); requireAuth',
};

/**
 * Internal-only routes served outside Fastify, which the route scan cannot
 * see. `marker` must still match the file, so an entry cannot outlive its route.
 */
export const DECLARED_INTERNAL_ROUTES = [
  {
    app: 'mcp-server',
    method: 'POST',
    path: '/tools/call',
    file: 'apps/mcp-server/src/server.ts',
    marker: /url\.pathname\s*===\s*'\/tools\/call'/,
    gate: 'handleToolsCall (X-Internal-Secret)',
  },
];

/** A preHandler / hook identifier that admits only peer services. */
const INTERNAL_GATE = /\brequire[A-Za-z]*(?:Internal|Service)[A-Za-z]*\b/;
const INTERNAL_SEGMENT = /(^|\/)internal(\/|$)/;
const ROUTE_VERBS = /\.\s*(get|post|put|patch|delete|all|head|options|route)\s*(?=[<(])/g;
const DEFAULT_INSTANCE_NAMES = ['fastify', 'app', 'server', 'instance'];

// ─── Source helpers ─────────────────────────────────────────────────────

const maskCache = new Map();
/** maskSource, once per distinct source text. */
function masked(src) {
  let m = maskCache.get(src);
  if (!m) {
    m = maskSource(src);
    maskCache.set(src, m);
  }
  return m;
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };

/** Index of the bracket closing the one at `start` in masked code, or -1. */
function matchClose(code, start) {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const c = code[i];
    if (OPEN[c]) depth++;
    else if (CLOSE[c]) {
      depth--;
      if (depth === 0) return i;
    }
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

function skipGeneric(code, start) {
  let depth = 0;
  for (let i = start; i < Math.min(code.length, start + 2000); i++) {
    if (code[i] === '<') depth++;
    else if (code[i] === '>' && code[i - 1] !== '=') {
      depth--;
      if (depth === 0) return i + 1;
    } else if (code[i] === '(' && depth === 0) return -1;
  }
  return -1;
}

function receiverAt(code, dot) {
  let j = dot - 1;
  while (j >= 0 && /\s/.test(code[j])) j--;
  let k = j;
  while (k >= 0 && /[\w$]/.test(code[k])) k--;
  return k === j ? null : code.slice(k + 1, j + 1);
}

/** A string literal or a template literal with no `${}`; null otherwise. */
function literal(text) {
  const t = text.trim();
  const q = /^(['"])([^'"\\]*)\1$/.exec(t);
  if (q) return q[2];
  const tpl = /^`([^`\\$]*)`$/.exec(t);
  return tpl ? tpl[1] : null;
}

function lineOf(src, index) {
  return src.slice(0, index).split('\n').length;
}

/** Joins a Fastify register prefix and a route path the way Fastify does. */
export function joinPath(prefix, path) {
  if (!prefix) return path || '/';
  if (!path) return prefix;
  return prefix.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`);
}

// ─── Route scan ─────────────────────────────────────────────────────────

/**
 * Route declarations in one file: { method, path, line, gate }. `gate` is the
 * internal-secret gate name when the route has one, else null.
 */
export function scanRoutes(src) {
  if (!/\.\s*(get|post|put|patch|delete|all|head|options|route)\s*[<(]/.test(src)) return [];
  const { code, noComments } = masked(src);
  const instances = new Set(DEFAULT_INSTANCE_NAMES);
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*FastifyInstance\b/g)) instances.add(m[1]);

  // A file-level addHook with an internal gate covers every route in the file.
  let fileGate = null;
  for (const m of noComments.matchAll(/\.\s*addHook\s*\(\s*['"](preHandler|onRequest|preValidation)['"]\s*,([^)]*)\)/g)) {
    const g = INTERNAL_GATE.exec(m[2]);
    if (g) fileGate = g[0];
  }

  const routes = [];
  for (const m of code.matchAll(ROUTE_VERBS)) {
    const verb = m[1];
    const receiver = receiverAt(code, m.index);
    if (!receiver || !instances.has(receiver)) continue;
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
    const text = (span) => noComments.slice(span[0], span[1]);

    let methods;
    let path;
    let gateText;
    let handlerText;
    if (verb === 'route') {
      const obj = text(args[0]);
      const url = /\burl\s*:\s*([^,\n}]+)/.exec(obj);
      const method = /\bmethod\s*:\s*(\[[^\]]*\]|[^,\n}]+)/.exec(obj);
      path = url ? literal(url[1]) : null;
      methods = method
        ? (method[1].match(/['"]([A-Za-z]+)['"]/g) ?? []).map((s) => s.slice(1, -1).toUpperCase())
        : [];
      gateText = obj;
      handlerText = '';
    } else {
      if (args.length < 2) continue;
      path = literal(text(args[0]));
      const last = text(args[args.length - 1]).trim();
      // A handler, not an options object: rules out client calls like
      // `client.get('/x', { headers })`.
      if (last.startsWith('{')) continue;
      methods = [verb === 'all' ? 'ALL' : verb.toUpperCase()];
      gateText = args.slice(1, -1).map(text).join('\n');
      handlerText = last;
    }
    const line = lineOf(src, m.index);
    if (path === null) {
      const raw = text(args[0]);
      if (/internal/.test(raw)) routes.push({ method: methods[0] ?? '?', path: null, raw: raw.trim(), line, gate: null });
      continue;
    }
    const first = /^(?:async\s*)?(?:function\s*[\w$]*\s*)?\([^)]*\)\s*(?::[^={]+)?(?:=>)?\s*\{\s*if\s*\(\s*!\s*\(?\s*await\s+([A-Za-z_$][\w$]*)\s*\(/.exec(handlerText);
    let gate = INTERNAL_GATE.exec(gateText)?.[0] ?? null;
    if (!gate && first && INTERNAL_GATE.test(first[1])) gate = first[1];
    if (!gate) gate = fileGate;
    for (const method of methods.length ? methods : ['?']) routes.push({ method, path, line, gate });
  }
  return routes;
}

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

/** Resolves a relative import specifier to a source file in `files`. */
function resolveImport(fromFile, spec, files) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), `${base}.ts`, join(base, 'index.ts')];
  return candidates.find((c) => files.has(c)) ?? null;
}

/**
 * The register prefixes each file's routes run under, from the app's
 * server.ts down through `x.register(importedPlugin, { prefix })` calls.
 * Map<file, Set<prefix>>; a file reached by no register chain is absent.
 */
export function registerPrefixes(srcDir, fileBodies) {
  const files = new Set(fileBodies.keys());
  const edges = new Map(); // parent -> [{ child, prefix }]
  for (const [file, body] of fileBodies) {
    if (!/\.\s*register\s*\(/.test(body)) continue;
    const { noComments } = masked(body);
    const imports = new Map();
    for (const m of noComments.matchAll(/\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"](\.[^'"]+)['"]/g)) {
      imports.set(m[1], m[2]);
    }
    for (const m of noComments.matchAll(/\bimport\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s+['"](\.[^'"]+)['"]/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) imports.set(name, m[2]);
      }
    }
    const out = [];
    for (const m of noComments.matchAll(/\.\s*register\s*\(\s*([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^{}]*)\})?\s*\)/g)) {
      const spec = imports.get(m[1]);
      if (!spec) continue;
      const child = resolveImport(file, spec, files);
      if (!child) continue;
      const p = m[2] ? /\bprefix\s*:\s*(['"`])([^'"`]*)\1/.exec(m[2]) : null;
      out.push({ child, prefix: p ? p[2] : '' });
    }
    edges.set(file, out);
  }
  const result = new Map();
  const root = [...files].find((f) => relative(srcDir, f).replace(/\\/g, '/') === 'server.ts');
  if (!root) return result;
  const visit = (file, prefix, depth) => {
    if (depth > 8) return;
    if (!result.has(file)) result.set(file, new Set());
    if (result.get(file).has(prefix)) return;
    result.get(file).add(prefix);
    for (const e of edges.get(file) ?? []) visit(e.child, e.prefix ? joinPath(prefix, e.prefix) : prefix, depth + 1);
  };
  visit(root, '', 0);
  return result;
}

/** The apps whose routes are scanned: Bam (api), every *-api, and mcp-server. */
export function serviceApps(appsDir) {
  return readdirSync(appsDir)
    .filter((a) => a === 'api' || a === 'mcp-server' || a.endsWith('-api'))
    .filter((a) => existsSync(join(appsDir, a, 'src')))
    .sort();
}

/**
 * Every route in the repo that is internal-only or listed as public, as
 * { app, method, path, file, line, gate, kind: 'internal' | 'public' },
 * plus the problems found while classifying.
 */
export function classifyRoutes(root, { publicRoutes = PUBLIC_INTERNAL_ROUTES, declared = DECLARED_INTERNAL_ROUTES } = {}) {
  const appsDir = join(root, 'apps');
  const routes = [];
  const problems = [];
  const seenPublic = new Set();
  for (const app of serviceApps(appsDir)) {
    const srcDir = join(appsDir, app, 'src');
    const bodies = new Map();
    for (const f of sourceFiles(srcDir)) bodies.set(f, readFileSync(f, 'utf8'));
    const prefixes = registerPrefixes(srcDir, bodies);
    for (const [file, body] of bodies) {
      const rel = relative(root, file).replace(/\\/g, '/');
      for (const r of scanRoutes(body)) {
        const where = `${rel}:${r.line}`;
        if (r.path === null) {
          problems.push(`${where}: route path ${r.raw} is not a literal, so the guard cannot place it`);
          continue;
        }
        const filePrefixes = prefixes.get(file);
        const looksInternal = r.gate || INTERNAL_SEGMENT.test(r.path);
        if (!filePrefixes) {
          if (looksInternal) {
            problems.push(`${where}: ${r.method} ${r.path} is in a file no register() chain from server.ts reaches, so its prefix is unknown`);
          }
          continue;
        }
        for (const prefix of filePrefixes) {
          const path = joinPath(prefix, r.path);
          const key = `${app} ${r.method} ${path}`;
          if (publicRoutes[key] !== undefined) {
            seenPublic.add(key);
            if (r.gate) problems.push(`${where}: ${key} is listed as public but is gated by ${r.gate}`);
            routes.push({ app, method: r.method, path, file: rel, line: r.line, gate: r.gate, kind: 'public' });
          } else if (r.gate || INTERNAL_SEGMENT.test(path)) {
            routes.push({ app, method: r.method, path, file: rel, line: r.line, gate: r.gate, kind: 'internal' });
          }
        }
      }
    }
  }
  for (const d of declared) {
    const p = join(root, d.file);
    if (!existsSync(p) || !d.marker.test(readFileSync(p, 'utf8'))) {
      problems.push(`DECLARED_INTERNAL_ROUTES entry ${d.app} ${d.method} ${d.path} no longer matches ${d.file}; remove or update it`);
      continue;
    }
    routes.push({ app: d.app, method: d.method, path: d.path, file: d.file, line: null, gate: d.gate, kind: 'internal' });
  }
  for (const [key, reason] of Object.entries(publicRoutes)) {
    if (!seenPublic.has(key)) problems.push(`PUBLIC_INTERNAL_ROUTES entry "${key}" matches no route; remove it`);
    if (typeof reason !== 'string' || !reason.trim()) problems.push(`PUBLIC_INTERNAL_ROUTES entry "${key}" has no reason`);
  }
  return { routes, problems };
}

// ─── nginx ──────────────────────────────────────────────────────────────

/** Tokens of an nginx config: words (quotes removed), '{', '}', ';'. */
function tokenize(text) {
  const tokens = [];
  const src = text.replace(/\r\n?/g, '\n');
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '{' || c === '}' || c === ';') {
      tokens.push(c);
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < src.length) {
          s += src[j + 1];
          j += 2;
        } else s += src[j++];
      }
      tokens.push({ word: s });
      i = j + 1;
    } else {
      let j = i;
      while (j < src.length && !/[\s{};]/.test(src[j])) j++;
      // `#` inside a word (e.g. a regex) is part of it; only a leading `#` comments.
      tokens.push({ word: src.slice(i, j) });
      i = j;
    }
  }
  return tokens;
}

/** Parses an nginx config into [{ name, args, block? }]. */
export function parseNginx(text) {
  const tokens = tokenize(text);
  let pos = 0;
  const parseBlock = () => {
    const out = [];
    while (pos < tokens.length) {
      const t = tokens[pos];
      if (t === '}') {
        pos++;
        return out;
      }
      if (t === ';' || t === '{') {
        pos++;
        continue;
      }
      const words = [];
      while (pos < tokens.length && typeof tokens[pos] === 'object') words.push(tokens[pos++].word);
      const end = tokens[pos++];
      const d = { name: words[0], args: words.slice(1) };
      if (end === '{') d.block = parseBlock();
      out.push(d);
    }
    return out;
  };
  return parseBlock();
}

function findServers(directives) {
  const out = [];
  for (const d of directives) {
    if (d.name === 'server' && d.block) out.push(d.block);
    else if (d.block) out.push(...findServers(d.block));
  }
  return out;
}

function unescapeRegexLiteral(s) {
  return /[\\^$.*+?()[\]{}|]/.test(s.replace(/\\[./-]/g, '')) ? null : s.replace(/\\([./-])/g, '$1');
}

/**
 * The locations of each server block: { kind: '=' | '^~' | '~' | '~*' | '',
 * pattern, upstream: { host, from, to } | null, denies: boolean }.
 * `upstream.from`/`to` map a public URI prefix to the upstream URI prefix.
 */
export function serverLocations(text) {
  return findServers(parseNginx(text)).map((server) =>
    server
      .filter((d) => d.name === 'location' && d.block)
      .map((d) => {
        const [a, b] = d.args;
        const kind = ['=', '^~', '~', '~*'].includes(a) && b !== undefined ? a : '';
        const pattern = kind ? b : a;
        const vars = new Map();
        for (const s of d.block.filter((x) => x.name === 'set')) vars.set(s.args[0], s.args[1]);
        const pass = d.block.find((x) => x.name === 'proxy_pass');
        const ret = d.block.find((x) => x.name === 'return');
        let upstream = null;
        if (pass) {
          const url = pass.args[0].replace(/\$([A-Za-z_][\w]*)/g, (all, v) => vars.get(`$${v}`) ?? all);
          const m = /^https?:\/\/([^/:]+)(?::\d+)?(\/.*)?$/.exec(url);
          if (m) {
            const host = m[1].replace(/\.railway\.internal$/, '');
            let from = kind === '' || kind === '^~' || kind === '=' ? pattern : null;
            let to = from === null ? null : m[2] ?? from;
            const rw = d.block.find((x) => x.name === 'rewrite');
            if (rw) {
              const rm = /^\^(.*)\(\.\*\)\$$/.exec(rw.args[0]);
              const tm = /^(.*)\$1$/.exec(rw.args[1] ?? '');
              const lit = rm ? unescapeRegexLiteral(rm[1]) : null;
              if (lit !== null && tm) {
                from = lit;
                to = tm[1];
              } else {
                from = null;
                to = null;
              }
            }
            upstream = { host, from, to };
          }
        }
        const denies = !pass && !!ret && Number(ret.args[0]) >= 400;
        return { kind, pattern, upstream, denies };
      }),
  );
}

/** nginx's location selection for a normalized URI; null when none matches. */
export function selectLocation(locations, uri) {
  const exact = locations.find((l) => l.kind === '=' && l.pattern === uri);
  if (exact) return exact;
  let best = null;
  for (const l of locations) {
    if ((l.kind === '' || l.kind === '^~') && uri.startsWith(l.pattern)) {
      if (!best || l.pattern.length > best.pattern.length) best = l;
    }
  }
  if (best && best.kind === '^~') return best;
  for (const l of locations) {
    if (l.kind === '~' || l.kind === '~*') {
      let re;
      try {
        re = new RegExp(l.pattern, l.kind === '~*' ? 'i' : '');
      } catch {
        continue;
      }
      if (re.test(uri)) return l;
    }
  }
  return best;
}

/** A concrete service path for a route path: each parameter becomes `x`. */
export function samplePath(path) {
  return path.replace(/:[A-Za-z_][\w]*(\([^)]*\))?/g, 'x').replace(/\*/g, 'x');
}

/** The part of a route path before its first parameter. */
function staticPart(path) {
  const i = path.search(/[:*]/);
  return i === -1 ? path : path.slice(0, i);
}

function describe(l) {
  return `location ${l.kind ? `${l.kind} ` : ''}${l.pattern}`;
}

/**
 * Decisions for one route against one config: every public URI the route
 * gets through a location proxying to its service, with what nginx does.
 * [{ uri, via, selected, outcome: 'proxied' | 'denied' | 'partial' | 'other' }]
 */
export function routeDecisions(route, servers) {
  const out = [];
  const service = samplePath(route.path);
  const staticService = staticPart(route.path);
  for (const locations of servers) {
    for (const l of locations) {
      const u = l.upstream;
      if (!u || u.host !== route.app || u.from === null) continue;
      let uri;
      let staticUri;
      if (l.kind === '=') {
        if (service !== u.to) continue;
        uri = u.from;
        staticUri = uri;
      } else {
        if (!service.startsWith(u.to)) continue;
        uri = u.from + service.slice(u.to.length);
        staticUri = staticService.startsWith(u.to) ? u.from + staticService.slice(u.to.length) : u.from;
      }
      const sel = selectLocation(locations, uri);
      let outcome = 'other';
      if (sel?.upstream?.host === route.app) outcome = 'proxied';
      else if (sel?.denies) {
        const hasParam = staticService !== route.path;
        const covers =
          sel.kind === '=' ? !hasParam : sel.kind === '^~' || sel.kind === '' ? sel.pattern.length <= staticUri.length : !hasParam;
        outcome = covers ? 'denied' : 'partial';
      }
      out.push({ uri, via: describe(l), selected: sel ? describe(sel) : null, outcome });
    }
  }
  return out;
}

/** Problems for every route against every config. `configs`: [{ name, text }]. */
export function evaluateExposure(routes, configs) {
  const problems = [];
  const table = [];
  for (const { name, text } of configs) {
    const servers = serverLocations(text);
    for (const r of routes) {
      const decisions = routeDecisions(r, servers);
      table.push({ config: name, route: r, decisions });
      const label = `${r.app} ${r.method} ${r.path}`;
      if (r.kind === 'internal') {
        for (const d of decisions) {
          if (d.outcome === 'proxied') {
            problems.push(`${name}: ${d.uri} proxies the internal-only route ${label} (${r.file}${r.line ? `:${r.line}` : ''}) via ${d.selected}`);
          } else if (d.outcome === 'partial') {
            problems.push(`${name}: ${d.selected} denies ${d.uri} but not every value of the path parameters of ${label}`);
          }
        }
      } else if (!decisions.some((d) => d.outcome === 'proxied')) {
        problems.push(
          `${name}: the public route ${label} no longer reaches its service (${decisions.map((d) => `${d.uri} -> ${d.selected}`).join(', ') || 'no location proxies to it'})`,
        );
      }
    }
  }
  return { problems, table };
}

function main() {
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
  const report = process.argv.includes('--report');
  log('check-internal-route-exposure: scanning service routes (takes a few seconds)');
  const { routes, problems } = classifyRoutes(REPO);
  const internal = routes.filter((r) => r.kind === 'internal');
  const pub = routes.filter((r) => r.kind === 'public');
  log(`check-internal-route-exposure: ${internal.length} internal-only and ${pub.length} public /internal routes; reading ${NGINX_CONFIGS.length} nginx configs`);
  const configs = NGINX_CONFIGS.map((name) => ({ name, text: readFileSync(join(REPO, name), 'utf8') }));
  const result = evaluateExposure(routes, configs);
  problems.push(...result.problems);

  if (report) {
    for (const row of result.table) {
      const r = row.route;
      const ds = row.decisions.map((d) => `${d.uri} ${d.outcome}`).join('; ') || 'no public path';
      console.log(`  ${row.config}  ${r.kind.padEnd(8)} ${r.app.padEnd(13)} ${r.method.padEnd(6)} ${r.path}  ->  ${ds}`);
    }
  }

  if (problems.length) {
    console.error(`check-internal-route-exposure: ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error(
      'Fix: add `location ^~ <public prefix> { return 404; }` for the internal route in infra/nginx/nginx.conf and ' +
        'infra/nginx/nginx-with-site.conf (then node scripts/gen-railway-configs.mjs), or, for a route a browser ' +
        'calls with a session, list it in PUBLIC_INTERNAL_ROUTES in scripts/check-internal-route-exposure.mjs.',
    );
    process.exit(1);
  }
  const apps = new Set(internal.map((r) => r.app));
  console.log(
    `check-internal-route-exposure: OK (${internal.length} internal-only routes in ${apps.size} services are denied at the public edge in ${configs.length} nginx configs; ${pub.length} public /internal routes still reach their service)`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
