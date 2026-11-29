// #459: the shared comment stripper used by the MCP tool scanners.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './strip-comments.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('an apostrophe in a line comment does not open a string', () => {
  const src = "// The PATCH body is the route's own shared schema\nconst x = { returns: 1 };\n";
  const out = stripComments(src);
  assert.ok(out.includes('returns: 1'));
  assert.ok(!out.includes("route's"));
});

test('an apostrophe in a block comment does not open a string, and line numbers are kept', () => {
  const src = "/* it's\n   two lines */\nconst y = 'keep // this';\n";
  const out = stripComments(src);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.ok(out.includes("'keep // this'"));
  assert.ok(!out.includes("it's"));
});

test('comment markers inside strings and templates are kept', () => {
  const src = 'const a = "http://x"; const b = `/* not a comment */`;';
  assert.equal(stripComments(src), src);
});

test('the MCP tool scanners import the shared stripper instead of defining their own', () => {
  for (const rel of ['scripts/extract-mcp-tool-schemas.mjs', 'scripts/check-tool-return-coverage.mjs']) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(text, /from '\.\/lib\/strip-comments\.mjs'/, `${rel} must import scripts/lib/strip-comments.mjs`);
    assert.doesNotMatch(text, /function\s+stripComments\s*\(/, `${rel} must not define its own stripComments`);
  }
});

// #474: the rule covers every scripts/**/*.mjs, not only the top level. A regex stripper is not
// literal-aware: a `/*` inside a string (a glob such as 'src/**/*.ts', a SQL fragment) opens a
// "comment" that swallows real code up to the next `*/`, which in a guard is a silent false
// negative. So a local strip*Comments function and the block-comment regex itself are both refused.
/** Files that may strip comments themselves, each with the reason. Shrink only. */
const STRIPPER_ALLOWLIST = new Map([
  ['scripts/lib/strip-comments.mjs', 'the one TypeScript/JavaScript comment stripper'],
  ['scripts/lib/strip-comments.test.mjs', 'this guard, which spells the patterns it refuses'],
  ['scripts/lib/migration-lint-rules.mjs', 'stripSqlComments: SQL (-- and /* */), not TypeScript'],
  ['scripts/lib/sql-top-level.mjs', 'normalize(): SQL statement text (-- and /* */), not TypeScript'],
]);

// Built from parts so this file's own source is not a match for them.
const LOCAL_STRIPPER = new RegExp(['function\\s+strip\\w*Comments\\s*\\(', '(?:const|let|var)\\s+strip\\w*Comments\\s*='].join('|'));
const BLOCK_COMMENT_REGEX = ['\\/', '\\*[\\s\\S]*?\\*', '\\/'].join('');

function scriptFiles(dir = join(ROOT, 'scripts'), out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) scriptFiles(full, out);
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function localStrippers(files = scriptFiles(), read = (f) => readFileSync(f, 'utf8')) {
  const offenders = [];
  for (const f of files) {
    const rel = relative(ROOT, f).split(sep).join('/');
    if (STRIPPER_ALLOWLIST.has(rel)) continue;
    const text = read(f);
    if (LOCAL_STRIPPER.test(text)) offenders.push(`${rel}: defines its own comment stripper`);
    if (text.includes(BLOCK_COMMENT_REGEX)) offenders.push(`${rel}: strips comments with a regex`);
  }
  return offenders;
}

test('no scripts/**/*.mjs defines its own comment stripper or strips comments with a regex', () => {
  assert.deepEqual(
    localStrippers(),
    [],
    "import { stripComments } from scripts/lib/strip-comments.mjs instead (SQL strippers are allowlisted in STRIPPER_ALLOWLIST)",
  );
});

test('the scan reaches nested directories and catches both shapes', () => {
  const nested = join(ROOT, 'scripts', 'docs', 'lib', 'x.mjs');
  const fakes = new Map([
    [nested, 'export function stripComments(s) { return s; }'],
    [join(ROOT, 'scripts', 'lib', 'y.mjs'), `const code = src.replace(/${BLOCK_COMMENT_REGEX}/g, '');`],
    [join(ROOT, 'scripts', 'lib', 'z.mjs'), "import { stripComments } from './strip-comments.mjs';"],
  ]);
  assert.deepEqual(localStrippers([...fakes.keys()], (f) => fakes.get(f)), [
    'scripts/docs/lib/x.mjs: defines its own comment stripper',
    'scripts/lib/y.mjs: strips comments with a regex',
  ]);
  assert.ok(scriptFiles().some((f) => relative(ROOT, f).split(sep).join('/') === 'scripts/docs/lib/tool-source.mjs'));
});

test('a glob in a string does not open a comment', () => {
  const src = "const g = 'src/**/*.ts'; const hidden = getDb();\nconst h = 'a*/';\n";
  assert.equal(stripComments(src), src);
});

test('every allowlisted file still exists', () => {
  for (const rel of STRIPPER_ALLOWLIST.keys()) {
    assert.doesNotThrow(() => readFileSync(join(ROOT, rel)), `${rel} is allowlisted but missing; drop it from STRIPPER_ALLOWLIST`);
  }
});
