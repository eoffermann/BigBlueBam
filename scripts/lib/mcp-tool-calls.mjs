// Static scan of the HTTP calls each MCP tool handler makes.
//
// Reads apps/mcp-server/src/tools/**/*.ts, splits each file at every
// registerTool(...) call, and inside each tool's block finds:
//   <client>.get|post|put|patch|delete(<path>)     method from the call name
//   <client>.request('<METHOD>', <path>)           method from the argument
//   method: '<METHOD>'                             fetch-style calls; paths come
//                                                  from `${...Url...}/path` templates
// The client variable names the app: `api` is Bam, `client` is the app the
// file is named after (beacon-tools.ts -> beacon), any other app name
// (banter, bond, brief, helpdesk, ...) is that app.
//
// Each call's path template is matched against the manifest's REST sources
// for that app ("METHOD /path" refs), so the scan yields the route ids a
// handler really reaches. A call whose path is a variable, or that matches
// no route, is reported as unresolved. Calls made through helper functions
// defined outside the tool's block are not seen.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function walk(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      walk(join(dir, e.name), out);
    } else if (e.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
}

/** Read the expression starting at text[i] up to the matching close of the enclosing call. */
function readArgument(text, i) {
  let depth = 0;
  let j = i;
  let quote = null;
  while (j < text.length) {
    const c = text[j];
    if (quote) {
      if (c === '\\') { j += 2; continue; }
      if (quote === '`' && c === '$' && text[j + 1] === '{') {
        // nested template expression
        let d = 1;
        j += 2;
        while (j < text.length && d > 0) {
          if (text[j] === '{') d++;
          else if (text[j] === '}') d--;
          else if (text[j] === '`') {
            // nested template literal inside ${...}
            j++;
            while (j < text.length && text[j] !== '`') j++;
          }
          j++;
        }
        continue;
      }
      if (c === quote) quote = null;
      j++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; j++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0) break;
    j++;
  }
  return text.slice(i, j).trim();
}

/**
 * Turn a path expression into a route-shaped template, or null when it is not
 * a literal. `${x}` filling a whole segment becomes `:p`; `${...}` glued to a
 * literal (a query-string builder) and anything after `?` are dropped.
 */
export function pathTemplate(expr) {
  const s = expr.trim();
  let body;
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    body = s.slice(1, -1);
  } else if (s.startsWith('`') && s.endsWith('`')) {
    body = s.slice(1, -1);
  } else {
    return null;
  }
  // Replace ${...} (balanced) with a marker.
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '$' && body[i + 1] === '{') {
      let d = 1;
      let j = i + 2;
      while (j < body.length && d > 0) {
        if (body[j] === '{') d++;
        else if (body[j] === '}') d--;
        j++;
      }
      out += '\u0000';
      i = j - 1;
      continue;
    }
    out += body[i];
  }
  out = out.split('?')[0];
  const segs = out.split('/').map((seg) => {
    if (seg === '\u0000') return ':p';
    return seg.replace(/\u0000/g, '');
  });
  const path = segs.join('/').replace(/\/+$/, '');
  if (!path.startsWith('/')) return null;
  return path || '/';
}

function appForClient(name, fileApp, apps) {
  if (name === 'api') return 'bam';
  if (name === 'client') return fileApp;
  if (apps.has(name)) return name;
  return null;
}

/** REST routes per app: [{ method, segs, id, ref }]. */
export function restRoutesByApp(catalog) {
  const byApp = new Map();
  for (const p of catalog.values()) {
    for (const s of p.sources ?? []) {
      if (s.source !== 'rest') continue;
      const m = s.ref.match(/^(\w+) (\/\S*)$/);
      if (!m) continue;
      if (!byApp.has(p.app)) byApp.set(p.app, []);
      byApp.get(p.app).push({ method: m[1], segs: m[2].split('/'), id: p.id, ref: s.ref });
    }
  }
  return byApp;
}

function matchRoute(routes, method, path) {
  const candidates = [path];
  if (path.startsWith('/v1/')) candidates.push(path.slice(3));
  else candidates.push(`/v1${path}`);
  let best = null;
  for (const cand of candidates) {
    const segs = cand.split('/');
    for (const r of routes ?? []) {
      if (r.method !== method || r.segs.length !== segs.length) continue;
      let params = 0;
      let ok = true;
      for (let k = 0; k < segs.length; k++) {
        const rs = r.segs[k];
        const cs = segs[k];
        if (rs === cs && !rs.startsWith(':')) continue;
        if (rs.startsWith(':')) { params++; continue; }
        ok = false;
        break;
      }
      // A ':p' call segment must land on a route parameter.
      if (ok && segs.some((cs, k) => cs === ':p' && !r.segs[k].startsWith(':'))) ok = false;
      if (ok && (!best || params < best.params)) best = { route: r, params };
    }
  }
  return best?.route ?? null;
}

/**
 * Scan every tool. Returns Map<tool, { file, methods: Set, calls: [{ method,
 * app, path, id, ref }], unresolved: string[] }>.
 */
export function scanToolCalls(root, catalog) {
  const dir = join(root, 'apps', 'mcp-server', 'src', 'tools');
  const files = [];
  walk(dir, files);
  const apps = new Set([...catalog.values()].map((p) => p.app));
  const routes = restRoutesByApp(catalog);
  const out = new Map();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const base = file.replace(/\\/g, '/').split('/').pop().replace(/\.ts$/, '');
    const fileApp = base.split('-')[0];
    const starts = [...text.matchAll(/registerTool\(\s*server\s*,\s*\{/g)].map((m) => m.index);
    for (let n = 0; n < starts.length; n++) {
      const block = text.slice(starts[n], n + 1 < starts.length ? starts[n + 1] : text.length);
      const nameMatch = block.match(/name:\s*['"`]([a-z0-9_]+)['"`]/);
      if (!nameMatch) continue;
      const tool = nameMatch[1];
      const entry = { file: relative(root, file).replace(/\\/g, '/'), methods: new Set(), calls: [], unresolved: [] };
      const record = (method, clientName, expr) => {
        entry.methods.add(method);
        const app = appForClient(clientName, fileApp, apps);
        const path = pathTemplate(expr);
        if (!app || !path) {
          entry.unresolved.push(`${method} ${clientName}:${expr.slice(0, 80)}`);
          return;
        }
        const r = matchRoute(routes.get(app), method, path);
        if (!r) {
          entry.unresolved.push(`${method} ${app}:${path}`);
          return;
        }
        entry.calls.push({ method, app, path, id: r.id, ref: r.ref });
      };
      for (const m of block.matchAll(/\b([a-zA-Z_]+)\s*\.\s*(get|post|put|patch|delete)\s*(?:<[^>()]*>)?\s*\(/g)) {
        const clientName = m[1];
        if (appForClient(clientName, fileApp, apps) === null && !['api', 'client'].includes(clientName)) continue;
        record(m[2].toUpperCase(), clientName, readArgument(block, m.index + m[0].length));
      }
      for (const m of block.matchAll(/\b([a-zA-Z_]+)\s*\.\s*request\s*(?:<[^>()]*>)?\s*\(\s*['"](\w+)['"]\s*,\s*/g)) {
        const method = m[2].toUpperCase();
        if (!HTTP_METHODS.has(method)) continue;
        record(method, m[1], readArgument(block, m.index + m[0].length));
      }
      // fetch-style: method literals plus `${...Url...}/path` templates.
      if (/\bfetch\s*\(/.test(block)) {
        const methods = [...block.matchAll(/\bmethod:\s*['"](\w+)['"]/g)].map((x) => x[1].toUpperCase());
        for (const mth of methods) entry.methods.add(mth);
        const uniq = [...new Set(methods)];
        for (const t of block.matchAll(/`\$\{[^`]*?\b(?:urls\.)?([a-z]*?)(?:Api)?Url\b[^`]*?\}(\/[^`]*)`/gi)) {
          const name = t[1].toLowerCase();
          const app = name === '' || name === 'api' ? 'bam' : apps.has(name) ? name : fileApp;
          const path = pathTemplate(`\`${t[2]}\``);
          const method = uniq.length === 1 ? uniq[0] : 'GET';
          if (!path || uniq.length !== 1) {
            entry.unresolved.push(`fetch ${t[0].slice(0, 80)}`);
            continue;
          }
          const r = matchRoute(routes.get(app), method, path);
          if (r) entry.calls.push({ method, app, path, id: r.id, ref: r.ref });
          else entry.unresolved.push(`${method} ${app}:${path}`);
        }
      }
      if (!out.has(tool)) out.set(tool, entry);
    }
  }
  return out;
}
