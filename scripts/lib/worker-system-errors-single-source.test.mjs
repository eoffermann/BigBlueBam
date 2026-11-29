// #483: the worker writes system_errors through one function, recordSystemError in
// apps/worker/src/utils/record-error.ts. Before #483 the column list and the column widths were
// encoded in five places (record-error.ts, a sweep recorder in storage-deferral.ts, a second
// recorder in bin-av-scan.job.ts, and inline inserts in the livekit-ip-drift and turn-cert-expiry
// jobs). The copies disagreed: one clipped only the message, so a long error code or route made
// the insert fail and the swallow-everything catch hid the row that should have reported the
// outage.
//
// This guard fails when any non-test file under apps/worker/src other than record-error.ts writes
// the table: a raw `INSERT INTO system_errors` or a Drizzle `.insert(systemErrors)`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './strip-comments.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = 'apps/worker/src/utils/record-error.ts';

const WRITES = [
  { re: /\bINSERT\s+INTO\s+"?(?:public"?\.)?"?system_errors"?/gi, what: 'INSERT INTO system_errors' },
  { re: /\.insert\(\s*(?:[\w$]+\.)?systemErrors\s*\)/g, what: '.insert(systemErrors)' },
];

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

/** Writes to system_errors in one file that are not the shared recorder. */
export function offenders(file, raw) {
  if (file === HOME) return [];
  const src = stripComments(raw);
  const out = [];
  for (const { re, what } of WRITES) {
    for (const m of src.matchAll(re)) {
      out.push(`${file}:${lineOf(src, m.index)}: writes system_errors directly (${what}); call recordSystemError from utils/record-error.ts`);
    }
  }
  return out;
}

/** Non-test worker source files that mention the table; `git grep` does the prefilter. */
function candidateFiles() {
  const out = execFileSync(
    'git',
    ['grep', '--untracked', '-l', '-i', '-E', 'system_errors|systemErrors', '--', 'apps/worker/src/*.ts'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => !/\.(test|spec)\.ts$|\.d\.ts$|\/__tests__\//.test(f));
}

test('the worker writes system_errors only through recordSystemError (#483)', () => {
  const files = candidateFiles();
  assert.ok(files.includes(HOME), `expected ${HOME} among the scanned files`);
  const found = files.flatMap((f) => offenders(f, readFileSync(join(ROOT, f), 'utf8')));
  assert.deepEqual(found, [], `One system_errors writer in the worker (#483):\n${found.join('\n')}`);
});

test('the shared recorder still holds the one insert, with every text column clipped', () => {
  const src = stripComments(readFileSync(join(ROOT, HOME), 'utf8'));
  assert.equal([...src.matchAll(/\bINSERT\s+INTO\s+system_errors\b/gi)].length, 1);
  assert.match(src, /export\s+async\s+function\s+recordSystemError\b/);
  for (const col of ['route', 'errorCode', 'message', 'stack']) {
    assert.match(src, new RegExp(`clip\\(\\s*input\\.${col}\\b`), `recordSystemError must clip ${col}`);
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
    [HOME]: 'await db.execute(sql`INSERT INTO system_errors (service) SELECT 1`);\n',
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
    [HOME, 0],
  ]);
});
