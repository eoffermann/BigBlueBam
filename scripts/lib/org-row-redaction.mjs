// #449: an organization row carries `settings`, which holds the per-org SMTP
// relay password (and anything else an admin stores there). Every response
// that returns an org row, or its settings, must pass it through
// publicOrgView / redactOrgSettings from @bigbluebam/shared.
//
// This scan finds, in every route file under apps/*/src, the variables bound
// to a FULL organizations row (getOrganization*, updateOrganization,
// db.select().from(organizations), insert(organizations).returning(), or a
// select that nests the whole table as `{ k: organizations }`), then flags any
// `.send(...)` body that uses such a variable whole (spread, bare value) or
// reads its `.settings` outside a publicOrgView(...) / redactOrgSettings(...)
// call. Reading a scalar column (`org.name`, `org.id`) is fine. In a route
// module the same check runs on every `return` expression (#460), because
// Fastify serializes a handler's return value just as it does a send body.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const REDACTORS = ['publicOrgView', 'redactOrgSettings'];

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

/** The text of a balanced (...) group starting at the '(' at `open`. */
function balanced(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return src.slice(open + 1);
}

/** Remove every redactor call (with its arguments) from a send body. */
function stripRedactorCalls(body) {
  let out = body;
  for (const name of REDACTORS) {
    const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(out))) {
      const open = m.index + m[0].length - 1;
      const inner = balanced(out, open);
      out = out.slice(0, m.index) + out.slice(open + inner.length + 2);
      re.lastIndex = m.index;
    }
  }
  return out;
}

/** Blank out string literals and comments so their words never match a name. */
export function blankLiteralsAndComments(src) {
  const out = src.split('');
  const blank = (i) => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  // A stack of open template literals; each entry counts `{` depth inside its
  // current `${ ... }` so a `}` that closes an interpolation is found.
  const templates = [];
  let i = 0;
  const n = src.length;
  const inCode = () => templates.length === 0 || templates[templates.length - 1] > 0;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (!inCode()) {
      // Inside a template literal's text.
      if (c === '\\') {
        blank(i);
        blank(i + 1);
        i += 2;
      } else if (c === '`') {
        templates.pop();
        i++;
      } else if (c === '$' && next === '{') {
        templates[templates.length - 1] = 1;
        i += 2;
      } else {
        blank(i);
        i++;
      }
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') blank(i++);
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      while (i < stop) blank(i++);
    } else if (c === "'" || c === '"') {
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blank(i++);
        blank(i++);
      }
      i++;
    } else if (c === '`') {
      templates.push(0);
      i++;
    } else {
      if (templates.length > 0) {
        if (c === '{') templates[templates.length - 1]++;
        else if (c === '}') templates[templates.length - 1]--;
      }
      i++;
    }
  }
  return out.join('');
}

const FULL_ROW_RHS = [
  /^orgService\.(?:getOrganization|getOrganizationCached|updateOrganization)\s*\(/,
  /^(?:db|tx)\s*\.select\(\s*\)\s*\.from\(\s*organizations\s*\)/,
  /^(?:db|tx)\s*\.insert\(\s*organizations\s*\)/,
];

/**
 * Every binding of a name in the file, in order, with whether it binds a full
 * organizations row. A send uses the latest binding of a name before it, which
 * is close enough to lexical scope for route handlers.
 */
export function orgRowBindings(src) {
  const bindings = [];
  const decl = /(?:const|let|var)\s+(?:\[\s*(\w+)\s*\]|(\w+))(?:\s*:[^=;\n]+)?\s*(=\s*(?=([\s\S]{0,160})))?/g;
  let m;
  while ((m = decl.exec(src))) {
    const rhs = (m[4] ?? '').replace(/^await\s+/, '');
    bindings.push({ name: m[1] ?? m[2], at: m.index, full: FULL_ROW_RHS.some((re) => re.test(rhs)) });
  }
  // `x = await orgService.updateOrganization(` after a separate `let x;`.
  const assign = /(?:^|[^\w.\s]|\s)(\w+)\s*=\s*await\s+orgService\.updateOrganization\s*\(/g;
  while ((m = assign.exec(src))) bindings.push({ name: m[1], at: m.index, full: true });
  bindings.sort((a, b) => a.at - b.at);
  const paths = [];
  // `.select({ org: organizations, ... })` nests the whole row under a key.
  const nested = /\.select\(\s*\{[^}]*?\b(\w+)\s*:\s*organizations\s*[,}]/g;
  while ((m = nested.exec(src))) paths.push(m[1]);
  return { bindings, paths };
}

/** Names whose latest binding before `at` is a full organizations row. */
function fullRowNamesAt(bindings, at) {
  const latest = new Map();
  for (const b of bindings) {
    if (b.at >= at) break;
    latest.set(b.name, b.full);
  }
  return [...latest].filter(([, full]) => full).map(([name]) => name);
}

const SAFE_FOLLOW = /^\s*!?\s*\??\.\s*(\w+)/;

function unsafeUses(body, pattern) {
  const hits = [];
  const re = new RegExp(pattern, 'g');
  let m;
  while ((m = re.exec(body))) {
    const after = body.slice(m.index + m[0].length);
    const f = SAFE_FOLLOW.exec(after);
    if (f && f[1] !== 'settings') continue;
    hits.push(m[0]);
  }
  return hits;
}

/**
 * The expression of the `return` statement whose expression starts at `start`:
 * up to a `;` at bracket depth 0, a closing bracket that ends the enclosing
 * block, or a line break at depth 0 that is not followed by a continuation
 * (`.x`, `?.`, `?`, `:`, `&&`, `||`, `??`).
 */
function returnExpression(src, start) {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return src.slice(start, i);
      depth--;
    } else if (c === ';' && depth === 0) return src.slice(start, i);
    else if (c === '\n' && depth === 0) {
      if (!/^\s*(?:\??\.|\?|:|&&|\|\||\?\?)/.test(src.slice(i + 1, i + 40))) return src.slice(start, i);
    }
  }
  return src.slice(start);
}

/**
 * Findings for one source file: [{ line, text }].
 *
 * Two response shapes are checked: the argument of `.send(...)`, and (#460)
 * the expression of a `return` statement, since Fastify serializes whatever
 * an async handler returns (`return { data: org }`). Pass `{ returns: false }`
 * for a file that is not a route module, where returning a row from a service
 * function is the normal thing to do.
 */
export function findUnredactedOrgSendsInSource(original, { returns = true } = {}) {
  const src = blankLiteralsAndComments(original);
  const { bindings, paths } = orgRowBindings(src);
  if (!bindings.some((b) => b.full) && paths.length === 0) return [];
  const findings = [];
  const seen = new Set();
  const check = (at, rawBody) => {
    const body = stripRedactorCalls(rawBody);
    const names = fullRowNamesAt(bindings, at);
    const patterns = [
      // Not a property (`x.org`), but a spread (`...org`) counts.
      ...names.map((n) => `(?<![\\w$])(?<![^.]\\.)${n}\\b`),
      ...paths.map((k) => `\\b\\w+\\.${k}\\b`),
    ];
    const line = src.slice(0, at).split('\n').length;
    for (const p of patterns) {
      for (const text of unsafeUses(body, p)) {
        const key = `${line}\u0000${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ line, text });
      }
    }
  };
  const send = /\.send\s*\(/g;
  let m;
  while ((m = send.exec(src))) {
    const open = m.index + m[0].length - 1;
    check(m.index, balanced(src, open));
  }
  if (returns) {
    const ret = /(?<![\w$.])return\s+/g;
    while ((m = ret.exec(src))) {
      const expr = returnExpression(src, m.index + m[0].length);
      // `return reply.send(...)` is the send scan's job; checking it twice
      // only duplicates its findings.
      if (/^\s*(?:await\s+)?\w+(?:\s*\.\s*\w+\s*\([^()]*\))*\s*\.\s*send\s*\(/.test(expr)) continue;
      check(m.index, expr);
    }
  }
  return findings;
}

/** A route module: a file under a routes/ directory or named *.routes.ts. */
export function isRouteFile(relPath) {
  return /(?:^|\/)routes\//.test(relPath) || /\.routes?\.ts$/.test(relPath);
}

/**
 * The apps/<app>/src TypeScript files that mention the organizations table or
 * orgService. `git grep` (native, parallel) does the prefilter; reading every
 * source file from node is minutes on a cold Windows disk. Falls back to a
 * plain walk outside a git checkout.
 */
function candidateFiles(root) {
  try {
    const out = execFileSync(
      'git',
      ['grep', '--untracked', '-l', '-E', '\\borganizations\\b|orgService\\.', '--', 'apps/*/src/*.ts'],
      { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    return out
      .split('\n')
      .filter(Boolean)
      .filter((f) => !/\.(test|spec)\.ts$|\.d\.ts$/.test(f))
      .map((f) => join(root, f));
  } catch (err) {
    // Exit status 1 means "no match"; anything else means no usable git.
    if (err && err.status === 1) return [];
    const appsDir = join(root, 'apps');
    return readdirSync(appsDir).flatMap((app) => walk(join(appsDir, app, 'src'), []));
  }
}

/** Findings across every apps/<app>/src file under `root`. */
export function findUnredactedOrgSends(root) {
  const out = [];
  for (const file of candidateFiles(root)) {
    const src = readFileSync(file, 'utf8');
    if (!/\borganizations\b|orgService\./.test(src)) continue;
    const rel = relative(root, file).split('\\').join('/');
    for (const f of findUnredactedOrgSendsInSource(src, { returns: isRouteFile(rel) })) {
      out.push({ file: rel, ...f });
    }
  }
  return out;
}
