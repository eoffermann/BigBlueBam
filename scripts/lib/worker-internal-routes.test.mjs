import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
// #424: every worker-to-service internal call must hit a route the target service registers.
//
// The worker's Bulwark jobs posted `/internal/...` while bulwark-api registers its internal routes
// under the `/v1` prefix, so every Bulwark job answered 404 on every compose stack since M6. The
// burn and bursar jobs passed `/v1/internal/...` and worked. Nothing tied the path a worker sends
// to the path a service serves, so the mistake was invisible until a live stack logged the 404s.
//
// The general fact: a path the worker sends to `apps/<app>-api` is a route that service mounts,
// with the prefix it mounts it under. This test checks that statically:
//   1. every `post<App>` helper in apps/worker/src/jobs/*-shared.ts and each call to it (direct,
//      through an injected `deps.post`, or forwarded through a wrapper such as runBurnSweep);
//   2. every template literal that starts with `${<app>InternalUrl()}`;
//   3. every template literal that starts with a `<APP>_API_INTERNAL_URL` (or BBB_API_INTERNAL_URL)
//      base, inline or through a const in the same file.
// Each path is matched against the routes declared in the target's route files, prefixed by how
// the service entry (src/server.ts, src/main.ts) registers that file. A `:name` segment whose
// handler dispatches on a fixed set of names (a `switch (name)` or a z.enum safeParse) must also
// get a name from that set. Anything the scanner cannot parse fails with file and line.
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKER_SRC = join(ROOT, 'apps', 'worker', 'src');
const JOBS = join(WORKER_SRC, 'jobs');

// Template interpolations in a path whose values come from elsewhere. Key: `<file>::<expr>`
// (file relative to apps/worker/src). Each source lists the concrete values the expression takes.
const TEMPLATE_SOURCES = {
  'jobs/bastion-engines.job.ts::engine': {
    file: 'worker.ts',
    re: /makeBastionEngineJob\(\s*'([^']+)'/g,
  },
};

const rel = (p) => relative(ROOT, p).split('\\').join('/');

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist') continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(ent.name) && !/\.test\.ts$/.test(ent.name)) out.push(p);
  }
  return out;
}

// Each file is read (and each path checked) at most once per run.
const readCache = new Map();
const read = (p) => {
  if (!readCache.has(p)) readCache.set(p, readFileSync(p, 'utf8'));
  return readCache.get(p);
};
const existsCache = new Map();
const exists = (p) => {
  if (!existsCache.has(p)) existsCache.set(p, existsSync(p));
  return existsCache.get(p);
};

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

/**
 * Split the argument list of a call whose `(` is at openIdx. Tracks nesting and skips string,
 * template and comment content. Returns { args: [{ text, start }], end } with end at the `)`.
 */
function splitArgs(text, openIdx) {
  assert.equal(text[openIdx], '(', 'splitArgs needs the index of an opening paren');
  const args = [];
  let depth = 0;
  let start = openIdx + 1;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i) + 1;
      continue;
    }
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (c === '`') {
      let tdepth = 0;
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') {
          i++;
          continue;
        }
        if (tdepth === 0 && text[i] === '`') break;
        if (text[i] === '$' && text[i + 1] === '{') {
          tdepth++;
          i++;
        } else if (tdepth > 0 && text[i] === '}') tdepth--;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        const last = text.slice(start, i);
        if (last.trim() !== '' || args.length > 0) args.push({ text: last, start });
        return { args, end: i };
      }
      continue;
    }
    if (c === ',' && depth === 1) {
      args.push({ text: text.slice(start, i), start });
      start = i + 1;
    }
  }
  throw new Error('unterminated argument list');
}

/** Classify one argument: a path literal, a template, or an identifier to follow. */
function classifyArg(raw) {
  const t = raw.trim();
  let m = /^'([^'\\]*)'$/.exec(t) || /^"([^"\\]*)"$/.exec(t);
  if (m) return { kind: 'literal', path: m[1] };
  m = /^`([^`]*)`$/.exec(t);
  if (m) return { kind: 'template', path: m[1] };
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return { kind: 'ident', name: t };
  return { kind: 'unknown', raw: t };
}

// ---------------------------------------------------------------------------------------------
// The target side: routes a service registers, with their mount prefix.
// ---------------------------------------------------------------------------------------------

const ROUTE_DECL = /\b[A-Za-z_$][\w$]*\.(get|post|put|patch|delete)\(\s*(['"`])(\/[^'"`]*)\2/g;
const ROUTE_OBJ = /\.route\(\s*\{([^}]*)\}/g;

/** Route declarations in one route-module source: [{ method, path, index }]. */
function routeDecls(src) {
  const out = [];
  for (const m of src.matchAll(ROUTE_DECL))
    out.push({ method: m[1].toUpperCase(), path: m[3], index: m.index });
  for (const m of src.matchAll(ROUTE_OBJ)) {
    const method = /method:\s*['"](\w+)['"]/.exec(m[1]);
    const url = /url:\s*['"](\/[^'"]*)['"]/.exec(m[1]);
    if (method && url) out.push({ method: method[1].toUpperCase(), path: url[1], index: m.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The value of a `prefix:` option in an options-object argument, or '' when there is none. */
function prefixOf(optText) {
  if (!optText) return '';
  const m = /prefix:\s*(['"`])([^'"`]*)\1/.exec(optText);
  if (m) return m[2];
  if (/prefix\s*:/.test(optText)) throw new Error(`non-literal register prefix: ${optText.trim()}`);
  return '';
}

/**
 * Map each plugin binding to the prefixes the entry source mounts it under. Handles
 *   register(X), register(X, { prefix }), a `for (const g of [A, B]) register(g, { prefix })`
 *   loop, and register(async (v1) => { v1.register(A) ... }, { prefix }).
 */
function mountPrefixes(src) {
  const mounts = new Map();
  const add = (name, prefix) => {
    if (!mounts.has(name)) mounts.set(name, new Set());
    mounts.get(name).add(prefix);
  };
  // Loop variables bound to an array of plugins.
  const loops = new Map();
  for (const m of src.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s+\[([^\]]*)\]\s*\)/g)) {
    loops.set(
      m[1],
      m[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }
  // Scoped plugins: register(async (v) => { ... }, opts). Their inner registers get the outer prefix.
  const scoped = [];
  for (const m of src.matchAll(/\.register\(/g)) {
    const open = m.index + m[0].length - 1;
    const { args } = splitArgs(src, open);
    if (args.length === 0) continue;
    const first = args[0].text.trim();
    const prefix = prefixOf(args[1]?.text);
    const fn =
      /^async\s*\(\s*(\w+)\s*\)\s*=>/.exec(first) ||
      /^async\s+function\s*\w*\s*\(\s*(\w+)\s*\)/.exec(first);
    if (fn) {
      scoped.push({
        start: args[0].start,
        end: args[0].start + args[0].text.length,
        param: fn[1],
        prefix,
      });
      continue;
    }
    if (!/^[A-Za-z_$][\w$]*$/.test(first)) continue;
    const outer = scoped.find((s) => m.index > s.start && m.index < s.end);
    if (outer) {
      // Only registers on the scoped instance inherit its prefix.
      const recv = /(\w+)\s*\.register\($/.exec(
        src.slice(Math.max(0, m.index - 40), m.index + m[0].length),
      );
      const base = recv && recv[1] === outer.param ? outer.prefix : '';
      for (const name of loops.get(first) ?? [first]) add(name, base + prefix);
    } else {
      for (const name of loops.get(first) ?? [first]) add(name, prefix);
    }
  }
  return mounts;
}

/** Relative imports in an entry source: binding name -> absolute .ts path. */
function relativeImports(src, fromFile) {
  const out = new Map();
  const toTs = (spec) => resolve(dirname(fromFile), spec.replace(/\.js$/, '.ts'));
  for (const m of src.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"](\.[^'"]+)['"]/g,
  )) {
    out.set(m[1], toTs(m[2]));
  }
  for (const m of src.matchAll(
    /import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s+from\s+['"](\.[^'"]+)['"]/g,
  )) {
    for (const part of m[1].split(',')) {
      const p = part.trim().replace(/^type\s+/, '');
      if (!p) continue;
      const [orig, alias] = p.split(/\s+as\s+/);
      out.set((alias ?? orig).trim(), toTs(m[2]));
    }
  }
  return out;
}

const serviceCache = new Map();

/** All routes a service mounts: [{ method, path, file, line, handler }]. */
function serviceRoutes(appDir) {
  if (serviceCache.has(appDir)) return serviceCache.get(appDir);
  const srcDir = join(ROOT, 'apps', appDir, 'src');
  const entries = ['server.ts', 'main.ts'].map((f) => join(srcDir, f)).filter(exists);
  if (entries.length === 0)
    throw new Error(`apps/${appDir}: no src/server.ts or src/main.ts to read routes from`);
  const routes = [];
  for (const entry of entries) {
    const src = read(entry);
    const imports = relativeImports(src, entry);
    for (const [binding, prefixes] of mountPrefixes(src)) {
      const file = imports.get(binding);
      if (!file || !exists(file)) continue;
      const routeSrc = read(file);
      const decls = routeDecls(routeSrc);
      decls.forEach((d, i) => {
        const handler = routeSrc.slice(d.index, decls[i + 1]?.index ?? routeSrc.length);
        for (const prefix of prefixes) {
          routes.push({
            method: d.method,
            path: prefix + d.path,
            file: rel(file),
            line: lineOf(routeSrc, d.index),
            handler,
          });
        }
      });
    }
  }
  if (routes.length === 0)
    throw new Error(`apps/${appDir}: found no mounted routes; the scanner needs updating`);
  serviceCache.set(appDir, routes);
  return routes;
}

let sharedSources;
function sharedEnumValues(name) {
  if (!sharedSources)
    sharedSources = walk(join(ROOT, 'packages', 'shared', 'src'))
      .map(read)
      .join('\n');
  const m = new RegExp(`export const ${name}\\s*=\\s*z\\.enum\\(\\s*([\\s\\S]*?)\\)`).exec(
    sharedSources,
  );
  if (!m) return null;
  let list = m[1].trim();
  if (/^[A-Za-z_$][\w$]*$/.test(list)) {
    const arr = new RegExp(`export const ${list}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(sharedSources);
    if (!arr) return null;
    list = arr[1];
  }
  return [...list.replace(/\/\/[^\n]*/g, '').matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
}

/** The names a `:param` handler accepts, or null when the param is free (an id). */
function dispatchNames(handler, param) {
  // A z.enum gate on the param is the authority (the handler 404s anything outside it).
  const zod = new RegExp(
    `(\\w+)\\.safeParse\\(\\s*\\(?\\s*request\\.params[^)]*\\)?\\s*\\.${param}\\b`,
  ).exec(handler);
  if (zod) {
    const vals = sharedEnumValues(zod[1]);
    if (!vals)
      throw new Error(`cannot resolve the ${zod[1]} enum the :${param} handler validates against`);
    return vals;
  }
  // Otherwise a `switch (param)` dispatcher: its cases plus any `param === '...'` branches.
  const sw = new RegExp(`switch\\s*\\(\\s*${param}\\s*\\)\\s*\\{`).exec(handler);
  if (sw) {
    const cases = [...handler.slice(sw.index).matchAll(/case\s+'([^']+)'\s*:/g)].map((x) => x[1]);
    const ifs = [...handler.matchAll(new RegExp(`\\b${param}\\s*===\\s*'([^']+)'`, 'g'))].map(
      (x) => x[1],
    );
    return [...cases, ...ifs];
  }
  return null;
}

/** The HTTP method of the fetch() that sends a URL built at idx; fails loudly when there is none. */
function methodNear(src, idx) {
  const re = /\bfetch(?:Impl)?\)?\s*\(/g;
  for (const m of src.matchAll(re)) {
    if (m.index < idx - 200) continue;
    if (m.index > idx + 1200) break;
    const { args, end } = splitArgs(src, m.index + m[0].length - 1);
    if (end < idx) continue;
    const opts = args[1]?.text ?? '';
    return (/method:\s*['"](\w+)['"]/.exec(opts)?.[1] ?? 'GET').toUpperCase();
  }
  return null;
}

/**
 * Match one worker path against a service's routes. Segments: a literal must equal a literal or
 * fill a `:param` (checked against the handler's dispatch names); `${x}` must fill a `:param`,
 * and then every value in `values[x]` must be an accepted name.
 */
function matchRoute(routes, method, path, values = {}) {
  const want = path.split('?')[0].split('/');
  const problems = [];
  for (const r of routes) {
    if (r.method !== method) continue;
    const have = r.path.split('/');
    if (have.length !== want.length) continue;
    let ok = true;
    const nameChecks = [];
    for (let i = 0; i < want.length && ok; i++) {
      const w = want[i];
      const h = have[i];
      const tpl = /^\$\{\s*([^}]+?)\s*\}$/.exec(w);
      if (h.startsWith(':'))
        nameChecks.push({ param: h.slice(1), given: tpl ? values[tpl[1]] : [w], expr: tpl?.[1] });
      else if (tpl || w.includes('${') || w !== h) ok = false;
    }
    if (!ok) continue;
    for (const c of nameChecks) {
      const accepted = dispatchNames(r.handler, c.param);
      if (!accepted) continue;
      if (!c.given) {
        problems.push(
          `\`\${${c.expr}}\` fills :${c.param} in ${r.file}:${r.line}, which only accepts named values; declare its source in TEMPLATE_SOURCES`,
        );
        ok = false;
        continue;
      }
      const bad = c.given.filter((v) => !accepted.includes(v));
      if (bad.length) {
        problems.push(
          `${r.file}:${r.line} :${c.param} does not accept ${bad.map((b) => `'${b}'`).join(', ')}`,
        );
        ok = false;
      }
    }
    if (ok) return { route: r };
  }
  return { route: null, problems };
}

// ---------------------------------------------------------------------------------------------
// The worker side: every internal call and the literal path it sends.
// ---------------------------------------------------------------------------------------------

/** `bulwark` -> `bulwark-api`; the worker's `api` / `BBB_API` -> `api`. */
function appDirFor(name) {
  const dir = name === 'api' ? 'api' : `${name}-api`;
  if (!exists(join(ROOT, 'apps', dir)))
    throw new Error(`no apps/${dir} for worker target '${name}'`);
  return dir;
}

function collectWorkerCalls() {
  const files = walk(WORKER_SRC);
  const sources = new Map(files.map((f) => [f, read(f)]));
  const calls = [];
  const errors = [];
  const helperApp = new Map();
  const urlFnApp = new Map();
  const sharedFiles = readdirSync(JOBS).filter((f) => /^[a-z]+-shared\.ts$/.test(f));

  for (const f of sharedFiles) {
    const app = f.replace(/-shared\.ts$/, '');
    const src = sources.get(join(JOBS, f));
    const posts = [...src.matchAll(/export\s+async\s+function\s+(post[A-Z]\w*)\s*\(/g)].map(
      (m) => m[1],
    );
    if (posts.length === 0)
      errors.push(
        `${rel(join(JOBS, f))}: no exported post<App>() helper found; the scanner needs updating`,
      );
    for (const p of posts) helperApp.set(p, app);
  }
  // Every <app>InternalUrl() function in the worker, shared or local.
  for (const [file, src] of sources) {
    for (const m of src.matchAll(/function\s+([a-z]+)InternalUrl\s*\(/g)) {
      if (urlFnApp.has(`${m[1]}InternalUrl`)) continue;
      try {
        urlFnApp.set(`${m[1]}InternalUrl`, appDirFor(m[1]));
      } catch (e) {
        errors.push(`${rel(file)}:${lineOf(src, m.index)}: ${e.message}`);
      }
    }
  }

  const add = (file, src, idx, app, method, arg, via) => {
    const where = `${rel(file)}:${lineOf(src, idx)}`;
    calls.push({ where, file, app, method, ...arg, via });
  };

  /** Follow an identifier path argument back to the callers of the enclosing function. */
  const follow = (file, src, idx, ident, app, method, depth) => {
    const where = `${rel(file)}:${lineOf(src, idx)}`;
    if (depth > 3) {
      errors.push(`${where}: path forwarded through too many functions`);
      return;
    }
    const before = src.slice(0, idx);
    const fns = [...before.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g)];
    const fn = fns[fns.length - 1];
    const params = fn ? fn[2].split(',').map((p) => p.trim().split(/[\s:=?]/)[0]) : [];
    const pos = params.indexOf(ident);
    if (!fn || pos < 0) {
      errors.push(
        `${where}: path argument \`${ident}\` is not a parameter of the enclosing function; pass a literal path`,
      );
      return;
    }
    let found = 0;
    for (const [f2, s2] of sources) {
      for (const m of s2.matchAll(new RegExp(`(?<![\\w$.])${fn[1]}\\(`, 'g'))) {
        if (/function\s+$/.test(s2.slice(Math.max(0, m.index - 20), m.index))) continue;
        const { args } = splitArgs(s2, m.index + m[0].length - 1);
        const a = args[pos];
        const w2 = `${rel(f2)}:${lineOf(s2, m.index)}`;
        if (!a) {
          errors.push(`${w2}: ${fn[1]}() call has no argument ${pos + 1}`);
          continue;
        }
        found++;
        const c = classifyArg(a.text);
        if (c.kind === 'ident') follow(f2, s2, m.index, c.name, app, method, depth + 1);
        else if (c.kind === 'unknown')
          errors.push(`${w2}: cannot read the path passed to ${fn[1]}(): ${c.raw}`);
        else add(f2, s2, m.index, app, method, c, `${fn[1]}()`);
      }
    }
    if (found === 0) errors.push(`${where}: no caller of ${fn[1]}() found to read its path from`);
  };

  for (const [file, src] of sources) {
    const isShared =
      sharedFiles.includes(file.split(/[\\/]/).pop()) &&
      rel(dirname(file)) === 'apps/worker/src/jobs';
    // 1a. Direct helper calls: postBulwark('/v1/...', ...).
    for (const [helper, app] of helperApp) {
      for (const m of src.matchAll(new RegExp(`(?<![\\w$.])${helper}\\(`, 'g'))) {
        const lead = src.slice(Math.max(0, m.index - 20), m.index);
        if (/(function|typeof)\s+$/.test(lead)) continue;
        const { args } = splitArgs(src, m.index + m[0].length - 1);
        const where = `${rel(file)}:${lineOf(src, m.index)}`;
        if (!args[0]) {
          errors.push(`${where}: ${helper}() called without a path`);
          continue;
        }
        const c = classifyArg(args[0].text);
        if (c.kind === 'ident') follow(file, src, m.index, c.name, appDirFor(app), 'POST', 1);
        else if (c.kind === 'unknown')
          errors.push(`${where}: cannot read the path passed to ${helper}(): ${c.raw}`);
        else add(file, src, m.index, appDirFor(app), 'POST', c, helper);
      }
    }
    // 1b. Injected helpers: a file that imports post<App> (value or type) and calls `<x>.post(`.
    const imported = [
      ...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/([a-z]+)-shared\.js['"]/g),
    ].flatMap((m) =>
      m[1]
        .split(',')
        .map((s) => s.trim().replace(/^type\s+/, ''))
        .filter((s) => helperApp.has(s)),
    );
    if (imported.length > 1 && /\.post\(/.test(src))
      errors.push(
        `${rel(file)}: imports several post helpers (${imported.join(', ')}); cannot tell which one .post() is`,
      );
    if (imported.length === 1) {
      const app = appDirFor(helperApp.get(imported[0]));
      for (const m of src.matchAll(/\b[A-Za-z_$][\w$]*\.post\(/g)) {
        const { args } = splitArgs(src, m.index + m[0].length - 1);
        const where = `${rel(file)}:${lineOf(src, m.index)}`;
        const c = classifyArg(args[0]?.text ?? '');
        if (c.kind === 'unknown' || c.kind === 'ident')
          errors.push(
            `${where}: cannot read the path passed to ${m[0]}): ${args[0]?.text.trim() ?? '(none)'}`,
          );
        else add(file, src, m.index, app, 'POST', c, `${m[0].slice(0, -1)} (${imported[0]})`);
      }
    }
    // 2. Templates that start with ${<app>InternalUrl()}.
    for (const m of src.matchAll(/`\$\{\s*([a-z]+InternalUrl)\(\)\s*\}([^`]*)`/g)) {
      const where = `${rel(file)}:${lineOf(src, m.index)}`;
      const app = urlFnApp.get(m[1]);
      if (!app) {
        errors.push(`${where}: ${m[1]}() is not defined in the worker`);
        continue;
      }
      if (/^\$\{\s*path\s*\}$/.test(m[2]) && isShared) continue; // the helper's own body
      if (!m[2].startsWith('/')) {
        errors.push(`${where}: cannot read the path after ${m[1]}(): ${m[2]}`);
        continue;
      }
      const method = methodNear(src, m.index);
      if (!method) {
        errors.push(`${where}: found no fetch() sending ${m[1]}()${m[2]}; cannot tell its method`);
        continue;
      }
      add(
        file,
        src,
        m.index,
        app,
        method,
        { kind: m[2].includes('${') ? 'template' : 'literal', path: m[2] },
        `${m[1]}()`,
      );
    }
    // 3. Templates on an <APP>_API_INTERNAL_URL base, inline or via a const in this file.
    const envBases = new Map();
    for (const m of src.matchAll(
      /const\s+(\w+)\s*=\s*[^;\n]*\b([A-Z][A-Z0-9_]*?)_API_INTERNAL_URL\b[^;\n]*;/g,
    ))
      envBases.set(m[1], m[2]);
    for (const m of src.matchAll(/`\$\{([^`]*?)\}(\/[^`]*)`/g)) {
      const expr = m[1];
      let envName = /\b([A-Z][A-Z0-9_]*?)_API_INTERNAL_URL\b/.exec(expr)?.[1];
      if (!envName && /^\s*\w+\s*$/.test(expr)) envName = envBases.get(expr.trim());
      if (!envName) continue;
      const where = `${rel(file)}:${lineOf(src, m.index)}`;
      let app;
      try {
        app = appDirFor(envName === 'BBB' ? 'api' : envName.toLowerCase());
      } catch (e) {
        errors.push(`${where}: ${e.message}`);
        continue;
      }
      const method = methodNear(src, m.index);
      if (!method) {
        errors.push(
          `${where}: found no fetch() sending ${envName}_API_INTERNAL_URL${m[2]}; cannot tell its method`,
        );
        continue;
      }
      add(
        file,
        src,
        m.index,
        app,
        method,
        { kind: m[2].includes('${') ? 'template' : 'literal', path: m[2] },
        `${envName}_API_INTERNAL_URL`,
      );
    }
  }
  return { calls, errors, helperApp };
}

/** Resolve `${x}` values for a template call from TEMPLATE_SOURCES (missing ones stay undefined). */
function templateValues(call) {
  const values = {};
  for (const m of call.path.matchAll(/\$\{\s*([^}]+?)\s*\}/g)) {
    const key = `${relative(WORKER_SRC, call.file).split('\\').join('/')}::${m[1]}`;
    const source = TEMPLATE_SOURCES[key];
    if (!source) continue;
    const src = read(join(WORKER_SRC, source.file));
    values[m[1]] = [...src.matchAll(source.re)].map((x) => x[1]);
    if (values[m[1]].length === 0)
      throw new Error(`TEMPLATE_SOURCES['${key}'] found no values in ${source.file}`);
  }
  return values;
}

/** Check every call; returns the list of failure lines. */
function checkCalls(calls) {
  const failures = [];
  for (const call of calls) {
    let routes;
    try {
      routes = serviceRoutes(call.app);
    } catch (e) {
      failures.push(`${call.where}: ${e.message}`);
      continue;
    }
    let values;
    try {
      values = templateValues(call);
    } catch (e) {
      failures.push(`${call.where}: ${e.message}`);
      continue;
    }
    const { route, problems } = matchRoute(routes, call.method, call.path, values);
    if (route) continue;
    const tail = call.path.split('?')[0].split('/').pop();
    const near = routes
      .filter((r) => r.path.endsWith(`/${tail}`) || r.path.endsWith('/:name'))
      .map((r) => `${r.method} ${r.path} (${r.file}:${r.line})`);
    const why = problems.length ? `; ${problems.join('; ')}` : '';
    const hint = near.length ? `. Nearest: ${near.slice(0, 4).join(', ')}` : '';
    failures.push(
      `${call.where}: ${call.method} ${call.path} via ${call.via} matches no route apps/${call.app} registers${why}${hint}`,
    );
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------

test('splitArgs and classifyArg read literal, template and identifier paths', () => {
  const src = "postX('/v1/internal/a', { b: [1, 2], c: f(3) }, 60_000)";
  const { args } = splitArgs(src, src.indexOf('('));
  assert.equal(args.length, 3);
  assert.deepEqual(classifyArg(args[0].text), { kind: 'literal', path: '/v1/internal/a' });
  assert.deepEqual(classifyArg('`/v1/internal/engines/${engine}`'), {
    kind: 'template',
    path: '/v1/internal/engines/${engine}',
  });
  assert.deepEqual(classifyArg(' path '), { kind: 'ident', name: 'path' });
  assert.equal(classifyArg("base + '/x'").kind, 'unknown');
});

test('mountPrefixes reads direct, loop and scoped registrations', () => {
  const direct = mountPrefixes(
    "await fastify.register(a, { prefix: '/v1' });\nawait fastify.register(b);",
  );
  assert.deepEqual([...direct.get('a')], ['/v1']);
  assert.deepEqual([...direct.get('b')], ['']);
  const loop = mountPrefixes(
    "for (const g of [a, b]) {\n  await fastify.register(g, { prefix: '/v1' });\n}",
  );
  assert.deepEqual([...loop.get('b')], ['/v1']);
  const scoped = mountPrefixes(
    "await fastify.register(\n  async (v1) => {\n    await v1.register(a);\n  },\n  { prefix: '/v1' },\n);",
  );
  assert.deepEqual([...scoped.get('a')], ['/v1']);
});

test('matchRoute needs the mount prefix and checks dispatch names', () => {
  const routes = [
    { method: 'POST', path: '/v1/internal/radar-sweep', file: 'x.ts', line: 1, handler: '' },
    {
      method: 'POST',
      path: '/v1/internal/engines/:name',
      file: 'y.ts',
      line: 2,
      handler: "switch (name) { case 'retention': break; }",
    },
  ];
  assert.ok(matchRoute(routes, 'POST', '/v1/internal/radar-sweep').route);
  assert.equal(
    matchRoute(routes, 'POST', '/internal/radar-sweep').route,
    null,
    'a path without the /v1 prefix must not match',
  );
  assert.ok(matchRoute(routes, 'POST', '/v1/internal/engines/retention').route);
  assert.equal(matchRoute(routes, 'POST', '/v1/internal/engines/nope').route, null);
  assert.ok(matchRoute(routes, 'POST', '/v1/internal/engines/${e}', { e: ['retention'] }).route);
  assert.equal(
    matchRoute(routes, 'POST', '/v1/internal/engines/${e}').route,
    null,
    'an unresolved template must not satisfy a dispatcher',
  );
});

test('every worker-to-service internal call hits a route the target registers, under its prefix', () => {
  const { calls, errors, helperApp } = collectWorkerCalls();
  if (process.env.DEBUG_WORKER_ROUTES)
    for (const c of calls)
      console.log(`${c.where}  ${c.method} apps/${c.app}${c.path}  via ${c.via}`);
  assert.deepEqual(
    errors,
    [],
    `worker internal-call scanner could not parse:\n  ${errors.join('\n  ')}`,
  );
  // Coverage floor, so a scanner that silently stops finding calls cannot pass.
  for (const [helper, app] of helperApp) {
    assert.ok(
      calls.some(
        (c) => c.via.includes(helper) || (c.app === appDirFor(app) && c.via.endsWith('()')),
      ),
      `found no call site for ${helper}()`,
    );
  }
  const bulwarkJobs = calls.filter(
    (c) => /bulwark-[a-z-]+\.job\.ts/.test(c.where) && c.app === 'bulwark-api',
  );
  assert.ok(
    bulwarkJobs.length >= 7,
    `expected the six bulwark postBulwark callers plus proposal-reconcile, found ${bulwarkJobs.length}`,
  );
  const failures = checkCalls(calls);
  assert.deepEqual(
    failures,
    [],
    `worker calls to unregistered internal routes:\n  ${failures.join('\n  ')}`,
  );
});
