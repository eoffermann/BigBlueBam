// #507: the worker's document-extraction jobs (Bulwark, Burn, Bursar) read a member-uploaded Bin
// file whole to feed its text to an engine. Each used to call getObjectBuffer with no size cap, so
// a multi-GB "contract" made the shared worker allocate all of it and could take every queue down.
// The one bounded read is readBinDocument in apps/worker/src/utils/document-read.ts (stat first,
// refuse over WORKER_DOCUMENT_MAX_BYTES, read with a hard byte limit). This guard fails when:
//  - a Bulwark, Burn or Bursar job reads a storage object any other way (getObjectBuffer,
//    streamObject, downloadObjectToFile, or the driver directly);
//  - one of the four known extraction jobs stops using readBinDocument (so the list cannot rot);
//  - getObjectBuffer is called anywhere else in the worker without a reviewed reason below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const WORKER_SRC = join(ROOT, 'apps', 'worker', 'src');
const JOBS = join(WORKER_SRC, 'jobs');

const EXTRACTION_JOBS = [
  'bulwark-extract.job.ts',
  'burn-extract-deliverables.job.ts',
  'bursar-parse-offer.job.ts',
  'bursar-derive-scope.job.ts',
];

// Unbounded whole-object reads that are allowed, each with why it cannot be a member's upload of
// arbitrary size.
const GET_OBJECT_BUFFER_ALLOWED = new Map([
  [
    `jobs${sep}blip-timelapse.job.ts`,
    'reads Blip capture frames the worker itself wrote (screen captures), not member uploads',
  ],
]);

const RAW_READ = /\b(?:getObjectBuffer|streamObject|downloadObjectToFile|getWorkerStorageDriver|requireEnvBootstrapDriver)\s*\(/;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.ts$/.test(name)) yield full;
  }
}

test('Bulwark, Burn and Bursar jobs read Bin documents only through readBinDocument', () => {
  const offenders = [];
  for (const name of readdirSync(JOBS)) {
    if (!/^(?:bulwark|burn|bursar)-.*\.ts$/.test(name)) continue;
    const text = readFileSync(join(JOBS, name), 'utf8');
    if (RAW_READ.test(text)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `Read Bin documents with readBinDocument (utils/document-read.ts):\n${offenders.join('\n')}`);
});

test('the four extraction jobs use readBinDocument', () => {
  const missing = EXTRACTION_JOBS.filter((name) => !/\breadBinDocument\s*\(/.test(readFileSync(join(JOBS, name), 'utf8')));
  assert.deepEqual(missing, []);
});

test('getObjectBuffer is called only from reviewed places in the worker', () => {
  const offenders = [];
  for (const file of walk(WORKER_SRC)) {
    const rel = relative(WORKER_SRC, file);
    if (rel === `utils${sep}storage.ts`) continue;
    if (!/\bgetObjectBuffer\s*\(/.test(readFileSync(file, 'utf8'))) continue;
    if (!GET_OBJECT_BUFFER_ALLOWED.has(rel)) offenders.push(rel);
  }
  assert.deepEqual(
    offenders,
    [],
    `getObjectBuffer has no size cap. Use readBinDocument for a member's document, or add a reviewed reason to GET_OBJECT_BUFFER_ALLOWED:\n${offenders.join('\n')}`,
  );
});

test('readBinDocument stats first and reads with a byte limit', () => {
  const text = readFileSync(join(WORKER_SRC, 'utils', 'document-read.ts'), 'utf8');
  assert.match(text, /await statObject\(/);
  assert.match(text, /streamObject\([\s\S]*maxBytes/);
  assert.doesNotMatch(text, /getObjectBuffer\s*\(/);
});
