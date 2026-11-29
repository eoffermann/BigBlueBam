// #472: two doc fixes (#462) were silently reverted by a later batch whose worktree held
// the old file copies. These assertions pin the facts so a revert fails CI instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('CLAUDE.md tells worker-job authors to bind the org (withOrgScope / orgDb) and names the guard', () => {
  const text = read('CLAUDE.md');
  assert.match(text, /worker's withOrgScope/, 'CLAUDE.md must state the worker org-binding rule (#447)');
  assert.match(text, /orgDb\(\)/, 'CLAUDE.md must name orgDb()');
  assert.match(text, /worker-rls-org-binding\.test\.mjs/, 'CLAUDE.md must name the guard that enforces it');
});

test('CLAUDE.md points agent-policy gate reads at the shared reader (#478)', () => {
  const text = read('CLAUDE.md');
  assert.match(text, /readAgentPolicyGateRow/, 'CLAUDE.md must name the shared gate reader');
  assert.match(text, /agent-policy-gate-read\.ts/, 'CLAUDE.md must name the shared reader module');
});

test('no guide tells readers to run the removed pnpm format script', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts?.format, undefined, 'the root format script was removed in #454');
  for (const rel of ['docs/guides/getting-started.md', 'docs/guides/development.md', 'README.md']) {
    if (!existsSync(join(ROOT, rel))) continue;
    const lines = read(rel).split('\n');
    const offenders = lines
      .map((l, i) => [i + 1, l])
      .filter(([, l]) => /^\s*pnpm format\b/.test(l));
    assert.deepEqual(offenders, [], `${rel} still instructs running pnpm format`);
  }
});
