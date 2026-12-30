// Tests for check-bolt-internal-url.mjs. Run: node --test scripts/check-bolt-internal-url.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBoltSenders, findGaps } from './check-bolt-internal-url.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fakeApps(files) {
  const root = mkdtempSync(join(tmpdir(), 'bolt-url-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

test('finds apps that send Bolt events and ignores tests', () => {
  const root = fakeApps({
    'alpha-api/src/routes/x.ts': "void publishBoltEvent('thing.created', 'alpha', {}, org);",
    'beta-api/src/env.ts': "BOLT_API_INTERNAL_URL: z.string().default('http://bolt-api:4006'),",
    'gamma-api/src/index.ts': 'export const x = 1;',
    'gamma-api/src/x.test.ts': "publishBoltEvent('a', 'b', {}, 'o')",
  });
  try {
    assert.deepEqual(findBoltSenders(root), ['alpha-api', 'beta-api']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a sender whose catalog entry lacks the address is a gap', () => {
  const gaps = findGaps(
    ['alpha-api', 'bolt-api', 'mcp-server'],
    [
      { name: 'alpha-api', env: { required: [], optional: ['LOG_LEVEL'] } },
      { name: 'bolt-api', env: { required: [], optional: [] } },
      { name: 'mcp-server', env: { required: [], optional: ['BOLT_API_URL'] } },
    ],
  );
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /alpha-api.*BOLT_API_INTERNAL_URL/);
});

test('mcp-server must list BOLT_API_URL, not the shared name', () => {
  const gaps = findGaps(
    ['mcp-server'],
    [{ name: 'mcp-server', env: { optional: ['BOLT_API_INTERNAL_URL'] } }],
  );
  assert.match(gaps[0] ?? '', /mcp-server.*BOLT_API_URL/);
});

test('the real deploy catalog gives every sender a Bolt address', async () => {
  const { APP_SERVICES } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/services.mjs')).href
  );
  const gaps = findGaps(findBoltSenders(join(REPO, 'apps')), APP_SERVICES);
  assert.deepEqual(gaps, []);
});
