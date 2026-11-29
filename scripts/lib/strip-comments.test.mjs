// #459: the shared comment stripper used by the MCP tool scanners.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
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

test('every scripts/*.mjs that scans apps/mcp-server tool source uses the shared stripper (no local copy)', () => {
  const offenders = readdirSync(join(ROOT, 'scripts'))
    .filter((f) => f.endsWith('.mjs'))
    .filter((f) => /function\s+stripComments\s*\(/.test(readFileSync(join(ROOT, 'scripts', f), 'utf8')));
  assert.deepEqual(offenders, [], 'define stripComments only in scripts/lib/strip-comments.mjs');
});
