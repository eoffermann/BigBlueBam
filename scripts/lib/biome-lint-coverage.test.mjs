// #454: every workspace lint script was `biome check ./src`, so ~560 test files were never linted,
// and scripts/check-biome-budget.mjs accepted that as covered because it only checked that the
// lint script started with `biome`. The check now fails when a workspace's Biome lint does not
// cover every top-level directory that holds TypeScript. This pins the coverage rule and checks
// the real workspaces against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintedPaths, typeScriptDirs, uncoveredDirs } from '../check-biome-budget.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('lintedPaths normalizes the path arguments of a biome command', () => {
  assert.deepEqual(lintedPaths(['check', './src']), ['src']);
  assert.deepEqual(lintedPaths(['check', './src', './test', '--max-diagnostics=0']), ['src', 'test']);
  assert.deepEqual(lintedPaths(['check', '.']), ['']);
  assert.deepEqual(lintedPaths(['check', './']), ['']);
  assert.deepEqual(lintedPaths(['lint', 'src/', 'e2e']), ['src', 'e2e']);
});

test('uncoveredDirs reports the TypeScript directories a lint skips', () => {
  assert.deepEqual(uncoveredDirs(['src', 'test'], ['src']), ['test']);
  assert.deepEqual(uncoveredDirs(['src', 'test'], ['src', 'test']), []);
  assert.deepEqual(uncoveredDirs(['.', 'src', 'test'], ['']), []);
  assert.deepEqual(uncoveredDirs(['.'], ['src']), ['.']);
  assert.deepEqual(uncoveredDirs(['src'], ['src/lib']), ['src']);
});

test('typeScriptDirs finds nested TypeScript and ignores build output and tool config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biome-cov-'));
  try {
    for (const d of ['src', 'test/unit', 'dist', 'node_modules/x', 'docs']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), '');
    writeFileSync(join(dir, 'test', 'unit', 'b.test.ts'), '');
    writeFileSync(join(dir, 'dist', 'c.ts'), '');
    writeFileSync(join(dir, 'node_modules', 'x', 'd.ts'), '');
    writeFileSync(join(dir, 'docs', 'e.d.ts'), '');
    writeFileSync(join(dir, 'vite.config.ts'), '');
    writeFileSync(join(dir, 'vitest.workspace.ts'), '');
    assert.deepEqual(typeScriptDirs(dir), ['src', 'test']);
    writeFileSync(join(dir, 'index.tsx'), '');
    assert.deepEqual(typeScriptDirs(dir), ['.', 'src', 'test']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every workspace Biome lint covers all of its TypeScript directories, test/ included', () => {
  const problems = [];
  let withTests = 0;
  for (const group of ['apps', 'packages']) {
    for (const name of readdirSync(join(repoRoot, group)).sort()) {
      const pj = join(repoRoot, group, name, 'package.json');
      if (!existsSync(pj)) continue;
      const lint = JSON.parse(readFileSync(pj, 'utf8')).scripts?.lint;
      if (!lint || !/^biome\s/.test(lint)) continue;
      const tsDirs = typeScriptDirs(join(repoRoot, group, name));
      if (tsDirs.includes('test')) withTests++;
      const missed = uncoveredDirs(tsDirs, lintedPaths(lint.split(/\s+/).slice(1)));
      if (missed.length) problems.push(`${group}/${name} ("${lint}") skips ${missed.join(', ')}`);
    }
  }
  assert.ok(withTests > 40, `expected to find the workspaces with a test/ tree, found ${withTests}`);
  assert.deepEqual(problems, []);
});
