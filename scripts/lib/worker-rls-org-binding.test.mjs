// #447: a worker job that reads or writes an RLS-protected table must do it with an org bound.
//
// The worker's pool (getDb() in apps/worker/src/utils/db.ts) carries no app.current_org_id. Under
// BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role, every query it sends to a table with row-level
// security sees no row and changes none, so the job "succeeds" having done nothing: the gap #432
// closed inside bulwark-api, burn-api and bursar-api, and that every worker job had too.
//
// The rule this guard holds: in apps/worker/src (jobs, lib, services, utils), a top-level function that
// queries an RLS-protected table never calls getDb(). It reads through orgDb() inside
// withOrgScope(orgId, ...) from apps/worker/src/utils/org-scope.ts, which reserves an org-bound
// connection through @bigbluebam/rls-connection; orgDb() throws outside a scope. A job file that
// queries such a table must import that module. A cross-org list or a row-id-to-org lookup goes
// through listOrgIds / resolveOrgId, which run definer functions that return org ids only.
//
// "Queries an RLS-protected table" means, after comments are stripped: a FROM / JOIN / UPDATE /
// INTO / DELETE FROM naming the table, an identifier bound to pgTable('<table>'), or an identifier
// imported from a local module that does either (a shared schema or engine module). The RLS table
// set is read from infra/postgres/migrations: literal ENABLE / DISABLE ROW LEVEL SECURITY, the
// 0116 ARRAY loop, and the prefix loops (bursar_%, bastion_%) applied to every table of that
// prefix. scripts/ci/create-rls-probe-role.sql's probe role is what makes the gap visible in CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MIGRATIONS = join(ROOT, 'infra', 'postgres', 'migrations');
const WORKER_SRC = join(ROOT, 'apps', 'worker', 'src');
const SCAN_DIRS = ['jobs', 'lib', 'services', 'utils'].map((d) => join(WORKER_SRC, d));
const JOBS_DIR = join(WORKER_SRC, 'jobs');
// #460: the files directly under apps/worker/src, above all worker.ts, which wires every processor
// and runs inline SQL of its own. They are held to the job-file rule (import org-scope when they
// touch an RLS table), so an inline processor added there cannot read on the unbound pool.
const topLevelFiles = () =>
  readdirSync(WORKER_SRC)
    .filter((n) => /\.ts$/.test(n) && !/\.(test|spec)\.ts$|\.d\.ts$/.test(n))
    .map((n) => join(WORKER_SRC, n))
    .filter((p) => statSync(p).isFile());
const isTopLevel = (f) => dirname(f) === WORKER_SRC;

// Files allowed to query an RLS-protected table on the unbound pool, each with the reason. An
// entry whose file no longer offends fails the guard, so the list cannot rot. Empty: every job
// that touched an RLS-protected table was moved onto an org binding in #447.
const ALLOWLIST = {};

const rel = (p) => relative(ROOT, p).split('\\').join('/');

/** The tables with row-level security after every migration, read from the migration text. */
function rlsTablesFrom(files) {
  const created = new Set();
  const enabled = new Set();
  const prefixes = new Set();
  for (const { text } of files) {
    for (const m of text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?([a-z_][a-z0-9_]*)/gi)) {
      created.add(m[1].toLowerCase());
    }
    for (const m of text.matchAll(
      /ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\.)?([a-z_][a-z0-9_]*)\s+(ENABLE|DISABLE) ROW LEVEL SECURITY/gi,
    )) {
      if (m[2].toUpperCase() === 'ENABLE') enabled.add(m[1].toLowerCase());
      else enabled.delete(m[1].toLowerCase());
    }
    if (/EXECUTE format\('ALTER TABLE %I ENABLE ROW LEVEL SECURITY'/.test(text)) {
      for (const m of text.matchAll(/unnest\(ARRAY\[([^\]]+)\]\)/g)) {
        for (const n of m[1].matchAll(/'([a-z_][a-z0-9_]*)'/g)) enabled.add(n[1]);
      }
      for (const m of text.matchAll(/table_name LIKE '([a-z_]+)\\_%'/g)) prefixes.add(`${m[1]}_`);
    }
  }
  for (const t of created) for (const p of prefixes) if (t.startsWith(p)) enabled.add(t);
  return enabled;
}

function loadRlsTables() {
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f, text: readFileSync(join(MIGRATIONS, f), 'utf8') }));
  return rlsTablesFrom(files);
}

/** Source text with block and line comments removed (line numbers preserved). */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

const SQL_REF = /\b(?:FROM|JOIN|UPDATE|INTO)\s+"?([a-z_][a-z0-9_]*)"?/gi;

/** RLS tables a source names in SQL or binds with pgTable, plus the identifiers bound to them. */
function tableRefs(src, rls) {
  const tables = [];
  for (const m of src.matchAll(SQL_REF)) {
    const t = m[1].toLowerCase();
    if (rls.has(t)) tables.push({ table: t, index: m.index });
  }
  const idents = new Map();
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*pgTable\(\s*['"]([a-z_][a-z0-9_]*)['"]/g)) {
    if (rls.has(m[2])) idents.set(m[1], m[2]);
  }
  return { tables, idents };
}

/** Top-level declarations: [{ name, start, end }], start/end as character offsets. */
function segments(src) {
  const starts = [];
  const re = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|var|class)\s+([A-Za-z_$][\w$]*))/gm;
  for (const m of src.matchAll(re)) starts.push({ name: m[1] ?? m[2], start: m.index });
  if (starts.length === 0 || starts[0].start > 0) starts.unshift({ name: '(module)', start: 0 });
  return starts.map((s, i) => ({ ...s, end: i + 1 < starts.length ? starts[i + 1].start : src.length }));
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

/**
 * Offenders in one file. `importedTokens` maps an identifier imported from a local module that
 * touches an RLS table to that table. `isJob` adds the module-level rule (import org-scope).
 */
function fileOffenders(file, raw, rls, importedTokens = new Map(), isJob = true) {
  const src = stripComments(raw);
  const { tables, idents } = tableRefs(src, rls);
  const tokens = new Map([...idents, ...importedTokens]);
  const out = [];
  let touches = tables.length > 0;
  for (const seg of segments(src)) {
    const body = src.slice(seg.start, seg.end);
    const hits = tables.filter((t) => t.index >= seg.start && t.index < seg.end).map((t) => ({ what: t.table, index: t.index }));
    for (const [ident, table] of tokens) {
      // The declaration of a pgTable binding is not a use of it.
      const useRe = new RegExp(`(?<![\\w$.])${ident.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
      for (const m of body.matchAll(useRe)) {
        const at = seg.start + m.index;
        const declared = new RegExp(`(?:const|let|var)\\s+${ident}\\s*=\\s*pgTable`).test(src.slice(Math.max(0, at - 20), at + ident.length + 12));
        if (declared) continue;
        if (/import\s*\{[^}]*$/.test(src.slice(Math.max(0, at - 300), at))) continue;
        hits.push({ what: `${ident} (${table})`, index: at });
      }
    }
    if (hits.length === 0) continue;
    touches = true;
    const unbound = body.search(/\bgetDb\s*\(/);
    if (unbound >= 0) {
      const first = hits.sort((a, b) => a.index - b.index)[0];
      out.push(
        `${file}:${lineOf(src, first.index)}: ${seg.name} queries ${first.what} on the unbound pool (getDb at line ${lineOf(src, seg.start + unbound)}); read it through orgDb() inside withOrgScope`,
      );
    }
  }
  if (isJob && touches && !/from\s+['"]\.\.?\/utils\/org-scope\.js['"]/.test(src)) {
    const first = tables[0];
    out.push(
      `${file}:${first ? lineOf(src, first.index) : 1}: queries ${first ? first.table : 'an RLS-protected table'} with no org binding (import withOrgScope / orgDb from utils/org-scope.js)`,
    );
  }
  if (/\bpostgres\s*\(/.test(src) || /\bdrizzle\s*\(/.test(src)) {
    if (touches) out.push(`${file}: opens its own database client; RLS-protected tables go through utils/org-scope.ts`);
  }
  return out;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p);
  }
  return out;
}

/**
 * The top-level declarations of a module that query an RLS-protected table without binding the
 * org themselves: name -> table. A declaration touches a table when it names it in SQL, binds it
 * with pgTable, or uses another touching declaration of the same module; one that calls
 * withOrgScope binds the org itself and passes nothing on (utils/smtp-config.ts's org loader).
 */
function touchingDeclarations(raw, rls) {
  const src = stripComments(raw);
  const segs = segments(src).map((s) => ({ ...s, body: src.slice(s.start, s.end) }));
  const touching = new Map();
  for (const s of segs) {
    if (/\bwithOrgScope\s*\(/.test(s.body)) continue;
    const { tables, idents } = tableRefs(s.body, rls);
    const t = tables[0]?.table ?? [...idents.values()][0];
    if (t) touching.set(s.name, t);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of segs) {
      if (touching.has(s.name) || s.name === '(module)' || /\bwithOrgScope\s*\(/.test(s.body)) continue;
      for (const [name, table] of touching) {
        if (name === s.name || name === '(module)') continue;
        if (new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(s.body)) {
          touching.set(s.name, table);
          changed = true;
          break;
        }
      }
    }
  }
  touching.delete('(module)');
  return touching;
}

/** Identifiers a file imports from a local module whose export queries an RLS table unbound. */
function importedRlsTokens(file, read, rls) {
  const src = stripComments(read(file));
  const tokens = new Map();
  for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    if (/^import\s+type\b/.test(m[0])) continue;
    const target = resolve(dirname(file), m[2].replace(/\.js$/, '.ts'));
    if (!existsSync(target)) continue;
    const touching = touchingDeclarations(read(target), rls);
    if (touching.size === 0) continue;
    for (const part of m[1].split(',')) {
      if (!part.trim() || part.trim().startsWith('type ')) continue;
      const [imported, local = imported] = part.trim().split(/\s+as\s+/).map((x) => x.trim());
      if (touching.has(imported)) tokens.set(local, touching.get(imported));
    }
  }
  return tokens;
}

function scan(rls) {
  const cache = new Map();
  const read = (f) => {
    if (!cache.has(f)) cache.set(f, readFileSync(f, 'utf8'));
    return cache.get(f);
  };
  const out = [];
  const files = [...topLevelFiles(), ...SCAN_DIRS.flatMap((d) => walk(d))];
  for (const f of files) {
    const isJob = f.startsWith(JOBS_DIR) || isTopLevel(f);
    out.push(...fileOffenders(rel(f), read(f), rls, importedRlsTokens(f, read, rls), isJob));
  }
  return { files, offenders: out };
}

test('the RLS table set read from the migrations covers the core, prefix-loop and literal tables', () => {
  const rls = loadRlsTables();
  for (const t of ['tasks', 'projects', 'organizations', 'organization_memberships', 'agent_proposals', 'bulwark_contracts', 'bursar_offers', 'bastion_controls', 'braid_profiles', 'basis_metrics']) {
    assert.ok(rls.has(t), `expected ${t} to be RLS-protected`);
  }
  // 0311 disabled RLS on sessions.
  assert.ok(!rls.has('sessions'), 'sessions had RLS disabled by 0311');
  assert.ok(!rls.has('bin_assets'), 'bin_assets has no RLS');
  assert.ok(rls.size > 100, `expected over 100 RLS tables, found ${rls.size}`);
});

test('no worker job queries an RLS-protected table on the unbound pool', () => {
  const rls = loadRlsTables();
  const { files, offenders } = scan(rls);
  assert.ok(files.length > 100, `expected to scan the worker's job sources, found ${files.length}`);
  assert.ok(files.some((f) => rel(f) === 'apps/worker/src/worker.ts'), 'apps/worker/src/worker.ts must be scanned (#460)');
  const allowed = new Set(Object.keys(ALLOWLIST));
  const unexpected = offenders.filter((o) => !allowed.has(o.split(':')[0]));
  assert.deepEqual(unexpected, [], `Bind the org for these reads (#447):\n${unexpected.join('\n')}`);
  const stale = [...allowed].filter((f) => !offenders.some((o) => o.startsWith(`${f}:`)));
  assert.deepEqual(stale, [], `ALLOWLIST entries that no longer offend; remove them:\n${stale.join('\n')}`);
});

test('the jobs that were moved onto an org binding still use it', () => {
  // A regression that drops the import would be caught above; this pins the intended set so a
  // rename that silently stops matching the table names is noticed.
  const expected = [
    'agent-webhook-dispatch.job.ts',
    'agent-webhook-dlq.job.ts',
    'bam-task-overdue-sweep.job.ts',
    'banter-feed-fanin.job.ts',
    'banter-pattern-match.job.ts',
    'banter-scheduled-post.job.ts',
    'basis-explain.job.ts',
    'basis-metric-snapshot.job.ts',
    'basis-movement-scan.job.ts',
    'basis-retention-sweep.job.ts',
    'bearing-recompute.job.ts',
    'braid-candidate-retention.job.ts',
    'braid-match-on-ingest.job.ts',
    'braid-proposal-reconcile.job.ts',
    'braid-rescan.job.ts',
    'bulwark-extract.job.ts',
    'bulwark-proposal-reconcile.job.ts',
    'burn-extract-deliverables.job.ts',
    'bursar-derive-scope.job.ts',
    'bursar-parse-offer.job.ts',
    'export.job.ts',
    'helpdesk-task-create.job.ts',
    'slack-import.job.ts',
    'sprint-close.job.ts',
    'task-link-title-fetch.job.ts',
  ];
  const missing = expected.filter((f) => !/\bwithOrgScope\s*\(/.test(readFileSync(join(JOBS_DIR, f), 'utf8')));
  assert.deepEqual(missing, []);
});

test('the detector flags unbound queries and passes bound ones', () => {
  const rls = new Set(['tasks', 'agent_runners', 'braid_profiles']);
  const imp = "import { orgDb, withOrgScope } from '../utils/org-scope.js';\n";
  const cases = {
    // Positive: an RLS table read on getDb().
    'a.ts': `${imp}export async function run() {\n  const db = getDb();\n  await db.execute(sql\`SELECT id FROM tasks\`);\n}\n`,
    // Positive: an RLS table with no org-scope import at all (db passed in).
    'b.ts': 'export async function run(db) {\n  await db.execute(sql`UPDATE tasks SET x = 1`);\n}\n',
    // Positive: a pgTable binding used through getDb().
    'c.ts': `${imp}const agentRunners = pgTable('agent_runners', {});\nexport async function run() {\n  await getDb().select().from(agentRunners);\n}\n`,
    // Negative: bound through withOrgScope / orgDb.
    'd.ts': `${imp}export async function run(org) {\n  await withOrgScope(org, () => orgDb().execute(sql\`SELECT id FROM tasks\`));\n}\n`,
    // Negative: getDb() for a table without RLS, in its own function.
    'e.ts': `${imp}async function lookup() {\n  return getDb().execute(sql\`SELECT org_id FROM banter_channels\`);\n}\nexport async function run(org) {\n  await withOrgScope(org, () => orgDb().execute(sql\`SELECT id FROM tasks\`));\n}\n`,
    // Negative: the table only named in a comment.
    'f.ts': 'export async function run() {\n  // reads FROM tasks once bound\n  /* UPDATE tasks */\n  await getDb().execute(sql`SELECT 1`);\n}\n',
  };
  const got = Object.entries(cases).map(([f, src]) => [f, fileOffenders(f, src, rls).length]);
  assert.deepEqual(got, [
    ['a.ts', 1],
    ['b.ts', 1],
    ['c.ts', 1],
    ['d.ts', 0],
    ['e.ts', 0],
    ['f.ts', 0],
  ]);
  // Positive: an identifier imported from a module that touches an RLS table, used on getDb().
  const viaImport = fileOffenders(
    'g.ts',
    `${imp}import { braidProfiles } from '../lib/braid/schema.js';\nexport async function run() {\n  await getDb().update(braidProfiles).set({});\n}\n`,
    rls,
    new Map([['braidProfiles', 'braid_profiles']]),
  );
  assert.equal(viaImport.length, 1);
  assert.match(viaImport[0], /braidProfiles \(braid_profiles\) on the unbound pool/);
});

test('a worker.ts-style inline processor is held to the job rule (#460)', () => {
  const rls = new Set(['tasks']);
  // Positive: an inline processor reading an RLS table on getDb(), the shape worker.ts could grow.
  const unbound = "const w = new Worker('q', async (job) => {\n  await getDb().execute(drizzleSql`SELECT id FROM tasks`);\n});\n";
  assert.equal(fileOffenders('apps/worker/src/worker.ts', unbound, rls).length, 2);
  // Negative: bound through ./utils/org-scope.js (worker.ts imports it with one dot).
  const bound = `import { orgDb, withOrgScope } from './utils/org-scope.js';\nconst w = new Worker('q', async (job) => {\n  await withOrgScope(job.data.org_id, () => orgDb().execute(drizzleSql\`SELECT id FROM tasks\`));\n});\n`;
  assert.deepEqual(fileOffenders('apps/worker/src/worker.ts', bound, rls), []);
  // Negative: the non-RLS table worker.ts updates today.
  const platform = "async function mirror() {\n  await getDb().execute(drizzleSql`UPDATE platform_backups SET x = 1`);\n}\n";
  assert.deepEqual(fileOffenders('apps/worker/src/worker.ts', platform, rls), []);
});

test('a shared module passes on only the exports that query an RLS table unbound', () => {
  const rls = new Set(['organizations', 'braid_profiles']);
  const mod = [
    "export const braidProfiles = pgTable('braid_profiles', {});",
    'function makeLoader(db) {\n  return () => db.execute(sql`SELECT value FROM system_settings`);\n}',
    'function makeOrgLoader() {\n  return (org) => withOrgScope(org, () => orgDb().execute(sql`SELECT settings FROM organizations`));\n}',
    'function makeUnboundOrgLoader(db) {\n  return (org) => db.execute(sql`SELECT settings FROM organizations`);\n}',
    'export async function platformConfig(db) {\n  return makeLoader(db)();\n}',
    'export async function orgConfig(db, org) {\n  return makeOrgLoader()(org);\n}',
    'export async function leakyOrgConfig(db, org) {\n  return makeUnboundOrgLoader(db)(org);\n}',
  ].join('\n');
  const touching = touchingDeclarations(mod, rls);
  assert.deepEqual([...touching.keys()].sort(), ['braidProfiles', 'leakyOrgConfig', 'makeUnboundOrgLoader']);
});

test('the migration parser follows ENABLE, DISABLE, ARRAY loops and prefix loops in order', () => {
  const rls = rlsTablesFrom([
    { text: "CREATE TABLE IF NOT EXISTS sessions (id int);\nCREATE TABLE widgets (id int);\nCREATE TABLE zz_a (id int);" },
    {
      text: "DO $$ BEGIN FOR tbl IN SELECT unnest(ARRAY['sessions', 'tasks']) LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl); END LOOP; END $$;",
    },
    { text: 'ALTER TABLE widgets ENABLE ROW LEVEL SECURITY;' },
    { text: "DO $$ BEGIN FOR tbl IN SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'zz\\_%' ESCAPE '\\' LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl); END LOOP; END $$;" },
    { text: 'ALTER TABLE sessions DISABLE ROW LEVEL SECURITY;' },
  ]);
  assert.deepEqual([...rls].sort(), ['tasks', 'widgets', 'zz_a']);
});
