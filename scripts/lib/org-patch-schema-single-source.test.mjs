// #455: the org-update body (a deep JSON merge patch of settings plus the
// optional expected_updated_at guard) is defined once, in
// packages/shared/src/schemas/organization.ts (updateOrgSchema and
// platformUpdateOrgSchema). The api routes parse with it, the SuperUser SPA
// client types its body from it, and the platform_update_org MCP tool builds
// its input from its shape. This fails when any of them declares the shape
// again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** The text of the registerTool({...}) call that names `tool`. */
function toolBlock(src, tool) {
  const at = src.indexOf(`name: '${tool}'`);
  assert.notEqual(at, -1, `${tool} not found`);
  const start = src.lastIndexOf('registerTool(', at);
  const end = src.indexOf('registerTool(', at);
  return src.slice(start, end === -1 ? undefined : end);
}

test('the shared schemas carry the merge-patch contract and the stale-write guard', () => {
  const src = read('packages/shared/src/schemas/organization.ts');
  assert.match(src, /export const updateOrgSchema = z\.object\(/);
  assert.match(src, /export const platformUpdateOrgSchema = updateOrgSchema\.extend\(/);
  assert.match(src, /expected_updated_at:/);
  assert.match(src, /RFC 7396/);
  assert.match(src, /logo_url: z\.string\(\)\.url\(\)\.nullable\(\)/);
});

test('PATCH /org parses with the shared updateOrgSchema and declares no body of its own', () => {
  const src = read('apps/api/src/routes/org.routes.ts');
  assert.match(src, /updateOrgSchema\.parse\(request\.body\)/);
  const patch = src.slice(src.indexOf("'/org',"), src.indexOf("'/org/smtp-settings'"));
  assert.doesNotMatch(patch, /settings:\s*z\.record\(/, 'PATCH /org redeclares settings');
  assert.doesNotMatch(patch, /staleWriteFields/, 'PATCH /org redeclares expected_updated_at');
});

test('PATCH /v1/platform/orgs/:id parses with the shared platformUpdateOrgSchema', () => {
  const src = read('apps/api/src/routes/platform.routes.ts');
  assert.match(src, /platformUpdateOrgSchema\.parse\(request\.body\)/);
  assert.doesNotMatch(src, /const updateOrgSchema\s*=/, 'platform.routes.ts declares a local updateOrgSchema');
  assert.doesNotMatch(src, /settings:\s*z\.record\(/, 'platform.routes.ts redeclares settings');
});

test('the platform_update_org MCP tool builds its input from the shared schema', () => {
  const block = toolBlock(read('apps/mcp-server/src/tools/platform-tools.ts'), 'platform_update_org');
  assert.match(block, /\.\.\.platformUpdateOrgSchema\.shape/);
  for (const field of ['name', 'plan', 'settings', 'logo_url', 'expected_updated_at']) {
    assert.doesNotMatch(block, new RegExp(`\\b${field}:\\s*z\\.`), `platform_update_org redeclares ${field}`);
  }
});

test('the Bolt parameter picker still sees every platform_update_org field', () => {
  // extract-mcp-tool-schemas.mjs resolves `...schema.shape` from the shared
  // schema source; without that the spread fields silently vanish.
  const gen = read('apps/bolt-api/src/services/mcp-tool-schemas.generated.ts');
  const at = gen.indexOf('"mcp_tool": "platform_update_org"');
  assert.notEqual(at, -1);
  const entry = gen.slice(at, gen.indexOf('"mcp_tool"', at + 10));
  for (const field of ['org_id', 'name', 'plan', 'logo_url', 'settings', 'expected_updated_at']) {
    assert.match(entry, new RegExp(`"name": "${field}"`), `generated schema lacks ${field}`);
  }
  assert.match(entry, /RFC 7396/);
});

test('no app redeclares the org-update body or its type', () => {
  let hits = '';
  try {
    hits = execFileSync(
      'git',
      [
        'grep', '--untracked', '-n', '-E',
        '(interface|type)\\s+(Platform)?UpdateOrgInput\\b|const\\s+(platformU|u)pdateOrgSchema\\s*=',
        '--', 'apps/*/src/*.ts', 'apps/*/src/*.tsx',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
  } catch (err) {
    if (err.status !== 1) throw err;
  }
  assert.equal(hits.trim(), '', `org-update body redeclared outside @bigbluebam/shared:\n${hits}`);
});
