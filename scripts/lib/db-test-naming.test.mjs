// #458: a test that opens a real database connection must be a DB suite by name.
//
// vitest.db-policy.mjs runs `test/**/*.db.test.ts` and `test/db/**/*.test.ts` under the DB budget
// (300 s per test and hook); every other test file lands in the unit project under vitest's 5 s /
// 10 s defaults. bursar-api's rls-backstop and baseline-immutability and burn-api's rls-backstop
// opened a Postgres connection under the unit names, timed out on a loaded host, and a timed-out
// run left rows behind for the next one to trip over. check-db-test-timeout-policy.mjs (#385)
// only sees files already named as DB suites, so the misnamed ones were invisible to it.
//
// The rule: a test file anywhere under apps/* or packages/* (test/ or src/) that calls
// `postgres(` (opens a postgres.js client) is either `test/**/*.db.test.ts` or under `test/db/`.
// Comments are ignored, and a type-only `import type postgres` is not a connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.turbo']);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name), out);
    } else if (/\.test\.[cm]?[jt]sx?$/.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

/** True when a package-relative test path is matched by the DB project (DB_TEST_INCLUDE). */
function isDbSuitePath(pkgRel) {
  return /^test\/.+\.db\.test\.ts$/.test(pkgRel) || /^test\/db\/.+\.test\.ts$/.test(pkgRel);
}

/** True when the source opens a postgres.js client (comments stripped). */
function opensDatabase(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  return /(?<![\w$.])postgres\s*\(/.test(code);
}

/** Offenders: `<pkg>/<path>` for each non-DB-named test file that opens a database. */
function offenders(root = ROOT, read = (f) => readFileSync(f, 'utf8')) {
  const out = [];
  for (const group of ['apps', 'packages']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const pkg = join(base, name);
      if (!existsSync(join(pkg, 'package.json'))) continue;
      for (const f of [...walk(join(pkg, 'test')), ...walk(join(pkg, 'src'))]) {
        const pkgRel = relative(pkg, f).split(sep).join('/');
        if (isDbSuitePath(pkgRel)) continue;
        if (opensDatabase(read(f))) out.push(`${group}/${name}/${pkgRel}`);
      }
    }
  }
  return out.sort();
}

test('every test that opens a database connection is named as a DB suite', () => {
  const found = offenders();
  assert.deepEqual(
    found,
    [],
    `These tests open a database but run under the unit timeouts. Rename them to *.db.test.ts under test/ (or move them under test/db/):\n${found.join('\n')}`,
  );
});

test('the scan sees the real DB suites (the detector is not blind)', () => {
  const dbNamed = [
    'apps/bursar-api/test/rls-backstop.db.test.ts',
    'apps/burn-api/test/rls-backstop.db.test.ts',
    'apps/worker/test/jobs-rls-enforce.db.test.ts',
  ];
  for (const f of dbNamed) assert.ok(opensDatabase(readFileSync(join(ROOT, f), 'utf8')), `${f} should open a database`);
});

test('the detector flags a connection outside a DB name and passes the rest', () => {
  assert.equal(opensDatabase("import postgres from 'postgres';\nconst sql = postgres(process.env.DATABASE_URL);"), true);
  assert.equal(opensDatabase("import type postgres from 'postgres';\nconst x: postgres.Sql = fake();"), false);
  assert.equal(opensDatabase('// postgres(url) is only mentioned here\n/* postgres(u) */\nprocess.env.DATABASE_URL = "x";'), false);
  assert.equal(opensDatabase('const c = createPostgres(url);'), false);
  assert.equal(isDbSuitePath('test/rls-backstop.db.test.ts'), true);
  assert.equal(isDbSuitePath('test/db/m4-runs.test.ts'), true);
  assert.equal(isDbSuitePath('test/rls-backstop.test.ts'), false);
  assert.equal(isDbSuitePath('src/jobs/x.db.test.ts'), false);

  const files = {
    [join('/r', 'apps', 'a', 'package.json')]: '{}',
    [join('/r', 'apps', 'a', 'test', 'bad.test.ts')]: 'const sql = postgres(URL);',
    [join('/r', 'apps', 'a', 'test', 'good.db.test.ts')]: 'const sql = postgres(URL);',
    [join('/r', 'apps', 'a', 'test', 'unit.test.ts')]: 'expect(1).toBe(1);',
  };
  // A fake tree through the same walker would need fs; check the per-file decision instead.
  const decided = Object.entries(files)
    .filter(([f]) => f.endsWith('.test.ts'))
    .filter(([f, src]) => !isDbSuitePath(relative(join('/r', 'apps', 'a'), f).split(sep).join('/')) && opensDatabase(src))
    .map(([f]) => relative(join('/r', 'apps', 'a'), f).split(sep).join('/'));
  assert.deepEqual(decided, ['test/bad.test.ts']);
});
