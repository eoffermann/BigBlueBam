// node --test scripts/lib/db-test-disposable-policy.test.mjs
// #466: DB suites run only against a clearly disposable database, never the shared dev database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  databaseName,
  dbTestProjects,
  dbTestsRefusal,
  DB_TEST_INCLUDE,
  guardedDbInclude,
  isDisposableDatabaseName,
} from '../../vitest.db-policy.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEV = 'postgresql://bigbluebam:pw@localhost:5432/bigbluebam';
const THROWAWAY = 'postgres://bigbluebam:pw@127.0.0.1:55464/bigbluebam_test';

test('the database name is read from the URL', () => {
  assert.equal(databaseName(DEV), 'bigbluebam');
  assert.equal(databaseName(THROWAWAY), 'bigbluebam_test');
  assert.equal(databaseName('postgres://x@localhost:1/'), null);
  assert.equal(databaseName('not a url'), null);
});

test('only "test" and "*_test" names are disposable', () => {
  for (const n of ['test', 'bigbluebam_test', 'b64_test']) assert.equal(isDisposableDatabaseName(n), true, n);
  for (const n of ['bigbluebam', 'test_bigbluebam', 'latest', 'bigbluebam-test', '', null]) {
    assert.equal(isDisposableDatabaseName(n), false, String(n));
  }
});

test('the shared dev database is refused, with a reason naming the variable and the opt-in', () => {
  const reason = dbTestsRefusal({ DATABASE_URL: DEV });
  assert.match(reason ?? '', /DATABASE_URL points at database "bigbluebam"/);
  assert.match(reason ?? '', /BBB_ALLOW_DB_TESTS=1/);
});

test('every configured URL must be disposable (the RLS probe URL too)', () => {
  assert.equal(dbTestsRefusal({ DATABASE_URL: THROWAWAY }), null);
  assert.match(dbTestsRefusal({ DATABASE_URL: THROWAWAY, RLS_PROBE_DATABASE_URL: DEV }) ?? '', /RLS_PROBE_DATABASE_URL/);
});

test('no URL means nothing to refuse (the suites skip themselves); the opt-in allows any name', () => {
  assert.equal(dbTestsRefusal({}), null);
  assert.equal(dbTestsRefusal({ DATABASE_URL: DEV, BBB_ALLOW_DB_TESTS: '1' }), null);
  assert.notEqual(dbTestsRefusal({ DATABASE_URL: DEV, BBB_ALLOW_DB_TESTS: 'true' }), null);
});

test('a refused db project includes no file locally, and throws under CI', () => {
  assert.deepEqual(guardedDbInclude(DB_TEST_INCLUDE, { DATABASE_URL: THROWAWAY }), DB_TEST_INCLUDE);
  assert.deepEqual(guardedDbInclude(DB_TEST_INCLUDE, { DATABASE_URL: DEV }), []);
  assert.throws(() => guardedDbInclude(DB_TEST_INCLUDE, { DATABASE_URL: DEV, CI: 'true' }), /would be skipped in CI/);
});

test('dbTestProjects routes the db project through the guard', () => {
  const saved = { ...process.env };
  try {
    process.env.DATABASE_URL = DEV;
    delete process.env.BBB_ALLOW_DB_TESTS;
    delete process.env.RLS_PROBE_DATABASE_URL;
    delete process.env.CI;
    const [, db] = dbTestProjects({});
    assert.deepEqual(db.test.include, []);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('bastion-api (the hand-written workspace) uses the guard too', () => {
  const ws = readFileSync(join(ROOT, 'apps/bastion-api/vitest.workspace.ts'), 'utf8');
  assert.match(ws, /include: guardedDbInclude\(/);
});

test('CI opts in, so the DB suites run there', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/test.yml'), 'utf8');
  assert.match(wf, /BBB_ALLOW_DB_TESTS: '1'/);
});
