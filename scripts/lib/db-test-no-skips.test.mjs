// node --test scripts/lib/db-test-no-skips.test.mjs
// #467: every |db| test file runs in CI. A suite gated on an extra env var throws under CI instead
// of skipping, and test.yml fails a shard whose vitest output shows a skipped |db| file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB_SKIP_ALLOWLIST, dbSuiteEnvReady, isCi, skippedDbFiles } from '../../vitest.db-policy.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECK = join(ROOT, 'scripts', 'ci', 'check-db-skips.mjs');

// Real vitest lines from CI (the skipped one is the #467 evidence), with the colors CI prints.
const PASSED = ' \x1b[32m✓\x1b[39m \x1b[35m|db|\x1b[39m test/live-schema.db.test.ts \x1b[2m(\x1b[22m\x1b[2m37 tests\x1b[22m\x1b[2m)\x1b[22m';
const SKIPPED = ' \x1b[33m↓\x1b[39m \x1b[35m|db|\x1b[39m test/db/m9-minio.test.ts \x1b[2m(1 test | 1 skipped)\x1b[22m';
const UNIT_SKIPPED = ' ↓ |unit| test/something.test.ts (1 test | 1 skipped)';

test('isCi reads CI=true and CI=1 only', () => {
  assert.equal(isCi({ CI: 'true' }), true);
  assert.equal(isCi({ CI: '1' }), true);
  assert.equal(isCi({ CI: 'false' }), false);
  assert.equal(isCi({}), false);
});

test('an env-gated DB suite runs when its vars are set, skips locally, and throws under CI', () => {
  assert.equal(dbSuiteEnvReady('x', ['A', 'B'], { A: '1', B: '2' }), true);
  assert.equal(dbSuiteEnvReady('x', ['A', 'B'], { A: '1' }), false);
  assert.throws(() => dbSuiteEnvReady('x', ['A', 'B'], { A: '1', CI: 'true' }), /needs B; under CI/);
});

test('skippedDbFiles finds a skipped |db| file through the colors and ignores passed and |unit| files', () => {
  assert.deepEqual(skippedDbFiles([PASSED, SKIPPED, UNIT_SKIPPED].join('\n')), ['test/db/m9-minio.test.ts']);
  assert.deepEqual(skippedDbFiles([PASSED, UNIT_SKIPPED].join('\n')), []);
});

test('every allowlisted skip carries a reason', () => {
  for (const [k, reason] of Object.entries(DB_SKIP_ALLOWLIST)) {
    assert.match(k, /^@\S+ \S+$/, `key "${k}" must be "<package> <file>"`);
    assert.ok(typeof reason === 'string' && reason.trim().length > 10, `${k} needs a real reason`);
  }
});

test('check-db-skips fails a run with a skipped |db| file and names the package and file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-skips-'));
  try {
    writeFileSync(join(dir, 'ok.log'), `@bigbluebam/api\n${PASSED}\n`);
    assert.doesNotThrow(() => execFileSync(process.execPath, [CHECK, dir], { stdio: 'pipe' }));
    writeFileSync(join(dir, 'bastion.log'), `@bigbluebam/bastion-api\n${SKIPPED}\n`);
    let err;
    try {
      execFileSync(process.execPath, [CHECK, dir], { stdio: 'pipe' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected check-db-skips to exit non-zero');
    assert.match(String(err.stderr), /@bigbluebam\/bastion-api test\/db\/m9-minio\.test\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('test.yml runs the skip check and gives the m9-minio suite a MinIO', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/test.yml'), 'utf8');
  assert.match(wf, /node scripts\/ci\/check-db-skips\.mjs/);
  assert.match(wf, /BASTION_MINIO_TEST_ENDPOINT=http:\/\/localhost:9000/);
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
  const image = compose.match(/^ {2}minio:\n(?: {4}.*\n)*? {4}image: (\S+)/m)?.[1];
  assert.ok(image, 'expected the minio service image in docker-compose.yml');
  assert.ok(wf.includes(`${image} server /data`), `test.yml must start the compose minio image (${image})`);
});

test('the m9-minio suite gates through dbSuiteEnvReady, not a bare skip', () => {
  const src = readFileSync(join(ROOT, 'apps/bastion-api/test/db/m9-minio.test.ts'), 'utf8');
  assert.match(src, /dbSuiteEnvReady\('bastion-api\/m9-minio', \['DATABASE_URL', 'BASTION_MINIO_TEST_ENDPOINT'\]\)/);
});
