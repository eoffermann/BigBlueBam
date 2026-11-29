// #458: the committed Railway outputs (railway/*.json, railway/README.md, railway/env-vars.md,
// infra/nginx/nginx.railway.conf) must be exactly what scripts/gen-railway-configs.mjs produces.
// railway/env-vars.md had drifted: about ten rows were in a different order from the service
// catalog because the catalog changed and the file was not regenerated. The generator's --check
// mode renders everything in memory and fails on any difference, so drift fails here instead of
// surfacing as an unrelated diff in someone else's change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

test('the committed Railway configs match gen-railway-configs.mjs (run it and commit on failure)', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'gen-railway-configs.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /match the generator/);
});
