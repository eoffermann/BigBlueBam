// #497: Bin's serving rule ("clean, or skipped when scanning is off") lives only in
// packages/shared/src/bin-version-scan.ts (BIN_SERVE_READ_POLICY, binVerdictReadable,
// BIN_SERVE_READABLE_STATUSES), and the scan statuses only in BIN_SCAN_STATUSES / BinScanStatus.
// #493 created that module, yet Bin itself (bin-api, the Bin SPA and the Bin worker jobs) kept
// hand-written copies, so a change to the rule would have left them behind. This guard fails on
// a hand-written copy in service or SPA source: the pair compared in code, the pair as a SQL
// `IN` list, or a re-typed status union. Tests are not scanned (they spell the values out on
// purpose).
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

const PATTERNS = [
  {
    re: /'clean'\s*,\s*'skipped'|'skipped'\s*,\s*'clean'/,
    why: "lists 'clean','skipped' by hand (use BIN_SERVE_READABLE_STATUSES)",
  },
  {
    re: /===\s*'clean'\s*\|\|[^;\n]*===\s*'skipped'|!==\s*'clean'\s*&&[^;\n]*!==\s*'skipped'/,
    why: 'compares clean/skipped by hand (use binVerdictReadable(status, BIN_SERVE_READ_POLICY))',
  },
  {
    // Bin's union carries 'skipped'; Bam attachments' own four-value union (no 'skipped') is a
    // different fact and is not matched.
    re: /'pending'\s*\|\s*'clean'\s*\|\s*'infected'[^;\n]*'skipped'|type\s+\w+\s*=\s*'clean'\s*\|\s*'infected'\s*\|\s*'skipped'/,
    why: 're-types the Bin scan statuses (use BinScanStatus)',
  },
];

export function offendersIn(rel, text) {
  if (rel === OWNER) return [];
  const out = [];
  for (const { re, why } of PATTERNS) if (re.test(text)) out.push(`${rel}: ${why}`);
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
