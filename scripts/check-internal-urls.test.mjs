// Tests for check-internal-urls.mjs. Run: node --test scripts/check-internal-urls.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findAddressReads, findCatalogGaps, isDockerOnlyUrl } from './check-internal-urls.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fakeApps(files) {
  const root = mkdtempSync(join(tmpdir(), 'internal-urls-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function keysOf(reads, app) {
  return [...(reads.get(app)?.keys() ?? [])].sort();
}

test('Docker-only hosts are dotless names or localhost', () => {
  assert.equal(isDockerOnlyUrl('http://book-api:4012'), true);
  assert.equal(isDockerOnlyUrl('http://localhost:4000/v1'), true);
  assert.equal(isDockerOnlyUrl('http://book-api.railway.internal:8080'), false);
  assert.equal(isDockerOnlyUrl('https://example.com'), false);
});

test('finds direct fallbacks, used env.ts defaults and Bolt senders; skips tests and unused defaults', () => {
  const root = fakeApps({
    'alpha-api/src/jobs/sync.ts':
      "const u = (process.env.BOOK_API_INTERNAL_URL ?? 'http://book-api:4012').replace(/\\/+$/, '');",
    'alpha-api/src/routes/x.ts': "void publishBoltEvent('thing.created', 'alpha', {}, org);",
    'alpha-api/src/routes/y.ts':
      "const b = (env as unknown as Record<string, string | undefined>).BOND_API_INTERNAL_URL ?? 'http://bond-api:4009';",
    'alpha-api/src/env.ts': [
      "  S3_ENDPOINT: z.string().default('http://minio:9000'),",
      "  MCP_INTERNAL_URL: z.string().default('http://mcp-server:3001'),",
      "  PUBLIC_URL: z.string().default('https://example.com'),",
    ].join('\n'),
    'alpha-api/src/lib/storage.ts': 'const endpoint = new URL(env.S3_ENDPOINT);',
    'alpha-api/src/lib/voice.ts': "const v = process.env.VOICE_AGENT_URL ?? 'http://voice-agent:4003';",
    'alpha-api/src/x.test.ts': "process.env.HELPDESK_API_INTERNAL_URL ?? 'http://helpdesk-api:4001'",
    'bolt-api/src/events.ts': "publishBoltEvent('a', 'b', {}, 'o')",
    'beta-api/src/a.ts': "const u = process.env.PEER_URL || 'https://peer.example.com';",
  });
  try {
    const reads = findAddressReads(root);
    assert.deepEqual(keysOf(reads, 'alpha-api'), [
      'BOLT_API_INTERNAL_URL',
      'BOND_API_INTERNAL_URL',
      'BOOK_API_INTERNAL_URL',
      'S3_ENDPOINT',
    ]);
    assert.equal(reads.has('bolt-api'), false, 'bolt-api needs no Bolt address');
    assert.equal(reads.has('beta-api'), false, 'a real hostname fallback is fine');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gaps: key not listed, no hint value, hint value Docker-only', () => {
  const reads = new Map([
    ['alpha-api', new Map([
      ['BOOK_API_INTERNAL_URL', ['a.ts']],
      ['BOND_API_INTERNAL_URL', ['b.ts']],
      ['S3_ENDPOINT', ['env.ts (default)']],
    ])],
    ['harness', new Map([['X_URL', ['h.ts']]])],
  ]);
  const catalog = [
    { name: 'alpha-api', env: { required: ['BOND_API_INTERNAL_URL'], optional: ['S3_ENDPOINT'] } },
  ];
  const hints = {
    BOND_API_INTERNAL_URL: { kind: 'computed', value: 'http://bond-api.railway.internal:8080' },
    S3_ENDPOINT: { kind: 'computed', value: 'http://minio:9000' },
  };
  const gaps = findCatalogGaps(reads, catalog, hints);
  assert.equal(gaps.length, 3);
  assert.match(gaps.join('\n'), /alpha-api: reads BOOK_API_INTERNAL_URL .*does not list it/);
  assert.match(gaps.join('\n'), /alpha-api: reads BOOK_API_INTERNAL_URL but env-hints\.mjs has no value/);
  assert.match(gaps.join('\n'), /S3_ENDPOINT is a Docker-only host/);
  assert.doesNotMatch(gaps.join('\n'), /harness/, 'apps with no catalog entry are not deployed');
});

test('mcp-server sends Bolt events through BOLT_API_URL', () => {
  const root = fakeApps({ 'mcp-server/src/t.ts': "publishBoltEvent('a', 'b', {}, 'o')" });
  try {
    assert.deepEqual(keysOf(findAddressReads(root), 'mcp-server'), ['BOLT_API_URL']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real code, deploy catalog and env hints agree', async () => {
  const { APP_SERVICES } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/services.mjs')).href
  );
  const { ENV_HINTS } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/env-hints.mjs')).href
  );
  const reads = findAddressReads(join(REPO, 'apps'));
  assert.ok(reads.get('worker')?.has('BOOK_API_INTERNAL_URL'), 'scanner sees the worker calendar sync read');
  assert.deepEqual(findCatalogGaps(reads, APP_SERVICES, ENV_HINTS), []);
});
