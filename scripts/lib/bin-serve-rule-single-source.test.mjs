// #497: Bin's serving rule ("clean, or skipped when scanning is off") lives only in
// packages/shared/src/bin-version-scan.ts (BIN_SERVE_READ_POLICY, binVerdictReadable,
// BIN_SERVE_READABLE_STATUSES), and the scan statuses only in BIN_SCAN_STATUSES / BinScanStatus.
// #493 created that module, yet Bin itself (bin-api, the Bin SPA and the Bin worker jobs) kept
// hand-written copies, so a change to the rule would have left them behind. This guard fails on
// a hand-written copy in service or SPA source: the pair compared in code, the pair as a SQL
// `IN` list, or a re-typed status union. Tests are not scanned (they spell the values out on
// purpose). #512 widened it to any quote style, either comparison order, the SQL OR/AND form,
// any union holding both 'clean' and 'skipped', and an object type or literal keyed by every
// status (the hand-written ScanOverview.counts it missed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.turbo', 'coverage', 'test', 'tests', '__tests__']);
const OWNER = ['packages', 'shared', 'src', 'bin-version-scan.ts'].join(sep);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(name) && !/\.(?:test|spec)\.[a-z]+$/.test(name)) yield full;
  }
}

function sourceRoots() {
  const roots = [];
  for (const top of ['apps', 'packages']) {
    for (const name of readdirSync(join(ROOT, top))) {
      const src = join(ROOT, top, name, 'src');
      if (existsSync(src)) roots.push(src);
    }
  }
  return roots;
}

// A string literal in any quote style (#512): 'clean', "clean" or `clean`.
const lit = (word) => `['"\`]${word}['"\`]`;
const CLEAN = lit('clean');
const SKIPPED = lit('skipped');
// One side of a comparison against a literal, in either operand order: `=== 'clean'` or
// `'clean' ===`.
const cmp = (op, word) => `(?:${op}\\s*${lit(word)}|${lit(word)}\\s*${op})`;
// `a OP1 ... JOIN ... OP2 b` in both orders of the two words, on one statement.
const pairJoined = (op, join) =>
  new RegExp(
    `${cmp(op, 'clean')}[^;\\n]*${join}[^;\\n]*${cmp(op, 'skipped')}|${cmp(op, 'skipped')}[^;\\n]*${join}[^;\\n]*${cmp(op, 'clean')}`,
    'i',
  );

const PATTERNS = [
  {
    re: new RegExp(`${CLEAN}\\s*,\\s*${SKIPPED}|${SKIPPED}\\s*,\\s*${CLEAN}`),
    why: "lists 'clean','skipped' by hand (use BIN_SERVE_READABLE_STATUSES)",
  },
  {
    re: pairJoined('[!=]==', '(?:\\|\\||&&)'),
    why: 'compares clean/skipped by hand (use binVerdictReadable(status, BIN_SERVE_READ_POLICY))',
  },
  {
    // SQL: `scan_status = 'clean' OR scan_status = 'skipped'`, or the negated AND form.
    re: pairJoined('(?<![!<>=])(?:=|<>|!=)(?!=)', '\\b(?:OR|AND)\\b'),
    why: 'compares clean/skipped by hand in SQL (use BIN_SERVE_READABLE_STATUSES)',
  },
  {
    // Any union of string literals that holds both 'clean' and 'skipped', in any order and with
    // any other members: Bin's scan-status union or a readable subset of it. Bam attachments'
    // own four-value union (no 'skipped') is a different fact and is not matched.
    re: new RegExp(
      `${CLEAN}(?:\\s*\\|\\s*${lit('\\w+')})*\\s*\\|\\s*${SKIPPED}|${SKIPPED}(?:\\s*\\|\\s*${lit('\\w+')})*\\s*\\|\\s*${CLEAN}`,
    ),
    why: 're-types the Bin scan statuses (use BinScanStatus)',
  },
];

const STATUS_KEYS = ['pending', 'clean', 'infected', 'error', 'skipped'];

/**
 * An object type or literal (no nested braces) that has every scan status as a key, any order.
 * A literal declared as `Record<BinScanStatus, ...>` (or `satisfies` it) is exempt: the compiler
 * already ties its keys to the shared list, so a new status fails to build rather than drift.
 */
function hasStatusKeyedObject(text) {
  for (const m of text.matchAll(/\{[^{}]*\}/g)) {
    if (!STATUS_KEYS.every((k) => new RegExp(`(?:^|[\\s,{;'"])${k}['"]?\\s*[?]?:`).test(m[0]))) continue;
    const before = text.slice(Math.max(0, m.index - 200), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const typedByShared = /Record<\s*\w*ScanStatus\s*,[^>]*>\s*=\s*$/.test(before) || /^\s*satisfies\s+Record<\s*\w*ScanStatus\s*,/.test(after);
    if (!typedByShared) return true;
  }
  return false;
}

export function offendersIn(rel, text) {
  if (rel === OWNER) return [];
  const out = [];
  for (const { re, why } of PATTERNS) if (re.test(text)) out.push(`${rel}: ${why}`);
  if (hasStatusKeyedObject(text)) {
    out.push(`${rel}: spells out every scan status as an object key (use BinScanCounts / emptyBinScanCounts)`);
  }
  return out;
}

test('the guard recognises each hand-written form', () => {
  assert.equal(offendersIn('x.ts', "AND scan_status IN ('clean', 'skipped')").length, 1);
  assert.equal(offendersIn('x.ts', "if (s === 'clean' || s === 'skipped') return;").length, 1);
  assert.equal(offendersIn('x.ts', "if (a.s !== 'clean' && a.s !== 'skipped') throw e;").length, 1);
  assert.equal(offendersIn('x.ts', "type S = 'pending' | 'clean' | 'infected' | 'error' | 'skipped';").length, 1);
  assert.equal(offendersIn('x.ts', "type ScanVerdict = 'clean' | 'infected' | 'skipped' | 'error';").length, 1);
  // Bam attachments' own scan status (no 'skipped') is a different fact.
  assert.equal(offendersIn('x.ts', "export type ScanStatus = 'pending' | 'clean' | 'infected' | 'error';").length, 0);
  assert.equal(offendersIn('x.ts', "if (binVerdictReadable(s, BIN_SERVE_READ_POLICY)) return;").length, 0);
  assert.equal(offendersIn(OWNER, "if (verdict === 'clean') return true; 'clean', 'skipped'").length, 0);
  // #512: the forms the first version let through.
  assert.equal(offendersIn('x.ts', 'const ok = ["clean", "skipped"];').length, 1);
  assert.equal(offendersIn('x.ts', 'const ok = [`skipped`, `clean`];').length, 1);
  assert.equal(offendersIn('x.ts', "if (s === 'skipped' || s === 'clean') return;").length, 1);
  assert.equal(offendersIn('x.ts', "if ('clean' === s || 'skipped' === s) return;").length, 1);
  assert.equal(offendersIn('x.ts', 'if (s !== "skipped" && s !== "clean") throw e;').length, 1);
  assert.equal(offendersIn('x.ts', "WHERE scan_status = 'clean' OR scan_status = 'skipped'").length, 1);
  assert.equal(offendersIn('x.ts', "WHERE scan_status = 'skipped' or scan_status = 'clean'").length, 1);
  assert.equal(offendersIn('x.ts', "WHERE scan_status <> 'clean' AND scan_status <> 'skipped'").length, 1);
  assert.equal(offendersIn('x.ts', "type Readable = 'clean' | 'skipped';").length, 1);
  assert.equal(offendersIn('x.ts', 'status: "skipped" | "clean" | "pending";').length, 1);
  assert.equal(
    offendersIn('x.ts', 'counts: { pending: number; clean: number; infected: number; error: number; skipped: number };').length,
    1,
  );
  assert.equal(offendersIn('x.ts', 'const c = { skipped: 0, error: 0, clean: 0, infected: 0, pending: 0 };').length, 1);
  // Not the rule: one status alone, a Bam four-key object, and the shared helpers.
  assert.equal(offendersIn('x.ts', "AND scan_status = 'pending' AND object_key <> ''").length, 0);
  assert.equal(offendersIn('x.ts', "if (s === 'clean') return; const t = 'skipped';").length, 0);
  assert.equal(offendersIn('x.ts', 'const c = { pending: 0, clean: 0, infected: 0, error: 0 };').length, 0);
  assert.equal(offendersIn('x.ts', 'const counts = emptyBinScanCounts();').length, 0);
  // An exhaustive map the compiler ties to the shared type is fine.
  const styled = "const s: Record<BinScanStatus, string> = { pending: 'a', clean: 'b', infected: 'c', error: 'd', skipped: 'e' };";
  assert.equal(offendersIn('x.ts', styled).length, 0);
});

test("no source outside the shared module hand-writes Bin's serve rule or scan statuses", () => {
  const offenders = [];
  for (const root of sourceRoots()) {
    for (const file of walk(root)) {
      offenders.push(...offendersIn(relative(ROOT, file), readFileSync(file, 'utf8')));
    }
  }
  assert.deepEqual(offenders, []);
});
