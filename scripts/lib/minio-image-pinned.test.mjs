// #476: docker-compose.yml ran minio/minio:latest after upstream stopped publishing it, so a
// fresh host could not pull MinIO and CI (#467) had already quietly moved to a different image.
// The fact: there is ONE MinIO image reference, pinned by release tag and digest, and it is the
// same string in compose, the CI MinIO step, the Railway passthrough Dockerfile, the deploy
// catalog and the docs that show it. This fails when any of them drifts or loses its pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INFRA_SERVICES } from '../deploy/shared/services.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// name:tag@sha256:<64 hex>, with a tag that is not "latest".
const PINNED = /^[a-z0-9][a-z0-9._/-]*:([A-Za-z0-9._-]+)@sha256:[0-9a-f]{64}$/;

/** [{ file, service, image }] for every service in every root compose file whose name or image mentions minio. */
function composeMinioImages() {
  const out = [];
  for (const file of readdirSync(ROOT).filter((f) => /^docker-compose.*\.ya?ml$/.test(f))) {
    let service = null;
    for (const line of read(file).split(/\r?\n/)) {
      const svc = /^ {2}([a-z0-9][a-z0-9_-]*):\s*$/.exec(line);
      if (svc) {
        service = svc[1];
        continue;
      }
      const img = /^ {4}image:\s*['"]?([^'"#\s]+)['"]?\s*(#.*)?$/.exec(line);
      if (img && service && (/minio/i.test(service) || /minio/i.test(img[1]))) {
        out.push({ file, service, image: img[1] });
      }
    }
  }
  return out;
}

function canonicalImage() {
  const main = composeMinioImages().filter((e) => e.file === 'docker-compose.yml' && e.service === 'minio');
  assert.equal(main.length, 1, 'docker-compose.yml must declare exactly one minio service image');
  return main[0].image;
}

function assertPinned(where, image) {
  const m = PINNED.exec(image);
  assert.ok(m, `${where}: MinIO image "${image}" must be pinned as name:tag@sha256:<digest>`);
  assert.notEqual(m[1], 'latest', `${where}: MinIO image "${image}" must pin a release tag, not latest`);
}

test('every compose MinIO image is pinned by release tag and digest', () => {
  const entries = composeMinioImages();
  assert.ok(entries.length > 0, 'expected at least one MinIO image in the compose files');
  for (const e of entries) assertPinned(`${e.file} service ${e.service}`, e.image);
});

test('every compose MinIO image equals docker-compose.yml', () => {
  const canonical = canonicalImage();
  for (const e of composeMinioImages()) {
    assert.equal(e.image, canonical, `${e.file} service ${e.service} runs a different MinIO image`);
  }
});

test('the CI MinIO step runs the compose MinIO image', () => {
  const canonical = canonicalImage();
  const refs = [...read('.github/workflows/test.yml').matchAll(/^\s*MINIO_IMAGE:\s*['"]?([^'"#\s]+)/gm)].map((m) => m[1]);
  assert.ok(refs.length > 0, '.github/workflows/test.yml no longer sets MINIO_IMAGE; update this test');
  for (const r of refs) assert.equal(r, canonical, '.github/workflows/test.yml MINIO_IMAGE differs from docker-compose.yml');
});

test('the Railway MinIO passthrough builds FROM the compose MinIO image', () => {
  const froms = [...read('infra/railway/minio/Dockerfile').matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(froms, [canonicalImage()]);
});

test('the deploy catalog lists the compose MinIO image', () => {
  const minio = INFRA_SERVICES.find((s) => s.name === 'minio');
  assert.ok(minio, 'minio missing from INFRA_SERVICES');
  assert.equal(minio.image, canonicalImage());
});

test('docs that name the MinIO image use the compose reference, never the unpublished upstream images', () => {
  const canonical = canonicalImage();
  for (const rel of ['docs/reference/BigBlueBam_Design_Document.md', 'docs/guides/operations.md']) {
    const text = read(rel);
    assert.ok(text.includes(canonical), `${rel} should show ${canonical}`);
    // An image use is an `image:` value, a FROM, or a line that starts with the image (a docker
    // run argument); prose that says the upstream image is gone is fine.
    const use = /(image:\s*|FROM\s+|^\s*)(quay\.io\/)?minio\/(minio|mc)\b/m.exec(text);
    assert.equal(use, null, `${rel} still uses an unpublished upstream MinIO image: ${use?.[0]}`);
  }
});
