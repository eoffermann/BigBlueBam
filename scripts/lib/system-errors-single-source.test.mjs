// One system_errors writer per app (#483 worker, #487 api).
//
// #483: the worker writes system_errors through one function, recordSystemError in
// apps/worker/src/utils/record-error.ts. Before #483 the column list and the column widths were
// encoded in five places (record-error.ts, a sweep recorder in storage-deferral.ts, a second
// recorder in bin-av-scan.job.ts, and inline inserts in the livekit-ip-drift and turn-cert-expiry
// jobs). The copies disagreed: one clipped only the message, so a long error code or route made
// the insert fail and the swallow-everything catch hid the row that should have reported the
// outage.
//
// #487: the api had the same shape in three places (the error-handler hook in
// system-errors.service.ts and both internal-system-errors routes), each clipping separately with
// different failure handling. They now all call writeSystemError in
// apps/api/src/services/system-errors.service.ts, with a caller-chosen onInsertError policy.
//
// This guard fails when any non-test file under apps/worker/src or apps/api/src other than that
// app's writer writes the table: a raw `INSERT INTO system_errors` or a Drizzle
// `.insert(systemErrors)`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './strip-comments.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Per app: the source tree scanned, the one file allowed to write, and what callers use. */
export const APPS = [
  {
    app: 'worker',
    src: 'apps/worker/src',
    home: 'apps/worker/src/utils/record-error.ts',
    use: 'call recordSystemError from utils/record-error.ts',
  },
  {
    app: 'api',
    src: 'apps/api/src',
    home: 'apps/api/src/services/system-errors.service.ts',
    use: 'call writeSystemError from services/system-errors.service.ts',
  },
];

const WRITES = [
  { re: /\bINSERT\s+INTO\s+"?(?:public"?\.)?"?system_errors"?/gi, what: 'INSERT INTO system_errors' },
  { re: /\.insert\(\s*(?:[\w$]+\.)?systemErrors\s*\)/g, what: '.insert(systemErrors)' },
];

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

/** Writes to system_errors in one file of `app` that are not that app's writer. */
export function offenders(file, raw, app = APPS[0]) {
  if (file === app.home) return [];
  const src = stripComments(raw);
  const out = [];
  for (const { re, what } of WRITES) {
    for (const m of src.matchAll(re)) {
      out.push(`${file}:${lineOf(src, m.index)}: writes system_errors directly (${what}); ${app.use}`);
    }
  }
  return out;
}

/** Non-test source files of one app that mention the table; `git grep` does the prefilter. */
function candidateFiles(app) {
  const out = execFileSync(
    'git',
    ['grep', '--untracked', '-l', '-i', '-E', 'system_errors|systemErrors', '--', `${app.src}/*.ts`],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => !/\.(test|spec)\.ts$|\.d\.ts$|\/__tests__\//.test(f));
}

for (const app of APPS) {
  test(`the ${app.app} writes system_errors only through ${app.home} (#483, #487)`, () => {
    const files = candidateFiles(app);
    assert.ok(files.includes(app.home), `expected ${app.home} among the scanned files`);
    const found = files.flatMap((f) => offenders(f, readFileSync(join(ROOT, f), 'utf8'), app));
    assert.deepEqual(found, [], `One system_errors writer in the ${app.app}:\n${found.join('\n')}`);
  });
}

test('the worker recorder still holds the one insert, with every text column clipped', () => {
  const src = stripComments(readFileSync(join(ROOT, APPS[0].home), 'utf8'));
  assert.equal([...src.matchAll(/\bINSERT\s+INTO\s+system_errors\b/gi)].length, 1);
  assert.match(src, /export\s+async\s+function\s+recordSystemError\b/);
  for (const col of ['route', 'errorCode', 'message', 'stack']) {
    assert.match(src, new RegExp(`clip\\(\\s*input\\.${col}\\b`), `recordSystemError must clip ${col}`);
  }
});

test('the api writer still holds the one insert, with every text column clipped', () => {
  const src = stripComments(readFileSync(join(ROOT, APPS[1].home), 'utf8'));
  assert.equal([...src.matchAll(/\.insert\(\s*systemErrors\s*\)/g)].length, 1);
  assert.equal([...src.matchAll(/\bINSERT\s+INTO\s+system_errors\b/gi)].length, 0);
  assert.match(src, /export\s+async\s+function\s+writeSystemError\b/);
  assert.match(src, /row\.service\.slice\(\s*0\s*,\s*SYSTEM_ERROR_LIMITS\.service\s*\)/, 'writeSystemError must clip service');
  for (const col of ['request_id', 'method', 'route', 'error_code', 'message', 'stack']) {
    assert.match(src, new RegExp(`clip\\(\\s*row\\.${col}\\b`), `writeSystemError must clip ${col}`);
  }
});

test('the guard flags the pre-#483 shapes and passes the shared call', () => {
  const cases = {
    // Positive: the old sweep recorder's INSERT ... SELECT.
    'a.ts': 'await db.execute(sql`\n  INSERT INTO system_errors (service, route)\n  SELECT \'worker\', ${r}\n`);\n',
    // Positive: the old cron shape, lower case and on one line.
    'b.ts': "await db.execute(sql`insert into system_errors (service, error_code, message, payload) values ('worker', ${c}, ${m}, '{}')`);\n",
    // Positive: a Drizzle insert, bare and through a schema namespace.
    'c.ts': 'await db.insert(systemErrors).values({ service: "worker" });\nawait db.insert(schema.systemErrors).values(row);\n',
    // Positive: a quoted, schema-qualified table name.
    'd.ts': 'sql`INSERT INTO "public"."system_errors" (service) VALUES (1)`;\n',
    // Negative: the shared call.
    'e.ts': "import { recordSystemError } from '../utils/record-error.js';\nawait recordSystemError(db, { route: 'x', errorCode: 'Y', message: 'z' });\n",
    // Negative: a read of the table (dedupe SELECT) is not a write.
    'f.ts': 'await db.execute(sql`SELECT payload FROM system_errors WHERE error_code = ${c} LIMIT 1`);\n',
    // Negative: a comment that names the old insert.
    'g.ts': '// used to INSERT INTO system_errors here\n/* db.insert(systemErrors) */\nconst x = 1;\n',
    // Negative: the recorder itself.
    [APPS[0].home]: 'await db.execute(sql`INSERT INTO system_errors (service) SELECT 1`);\n',
  };
  const got = Object.entries(cases).map(([f, src]) => [f, offenders(f, src).length]);
  assert.deepEqual(got, [
    ['a.ts', 1],
    ['b.ts', 1],
    ['c.ts', 2],
    ['d.ts', 1],
    ['e.ts', 0],
    ['f.ts', 0],
    ['g.ts', 0],
    [APPS[0].home, 0],
  ]);
});

test('the api guard flags the pre-#487 route inserts and passes the shared call', () => {
  const api = APPS[1];
  const cases = {
    // Positive: the old internal route's inline Drizzle insert.
    'apps/api/src/routes/internal-system-errors.routes.ts':
      'try {\n  await db.insert(systemErrors).values({ service: d.service, message: d.message });\n} catch (err) {}\n',
    // Positive: a raw SQL insert from some other api file.
    'apps/api/src/services/other.ts': 'await db.execute(sql`INSERT INTO system_errors (service, message) VALUES (${s}, ${m})`);\n',
    // Negative: the shared call.
    'apps/api/src/routes/x.ts': "await writeSystemError(row, { policy: 'log', log: request.log, message: 'x' });\n",
    // Negative: the superuser log reader.
    'apps/api/src/routes/superuser-logs.routes.ts': 'await db.execute(sql`SELECT * FROM system_errors WHERE ${where}`);\n',
    // Negative: the writer itself, and the worker's writer is not the api's home.
    [api.home]: 'await db.insert(systemErrors).values(clipSystemErrorRow(row));\n',
    [APPS[0].home]: 'await db.execute(sql`INSERT INTO system_errors (service) SELECT 1`);\n',
  };
  const got = Object.entries(cases).map(([f, src]) => [f, offenders(f, src, api).length]);
  assert.deepEqual(got, [
    ['apps/api/src/routes/internal-system-errors.routes.ts', 1],
    ['apps/api/src/services/other.ts', 1],
    ['apps/api/src/routes/x.ts', 0],
    ['apps/api/src/routes/superuser-logs.routes.ts', 0],
    [api.home, 0],
    [APPS[0].home, 1],
  ]);
});
