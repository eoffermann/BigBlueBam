#!/usr/bin/env node
// #467: fail CI when any `|db|` test file was skipped. Every DB suite must run in CI; a skip means
// the workflow is missing something the suite needs (a service, an env var) and the coverage is
// silently gone. Allowed skips live in DB_SKIP_ALLOWLIST in vitest.db-policy.mjs, with a reason.
//
// Usage: node scripts/ci/check-db-skips.mjs <log dir>
// The dir holds one `<package>.log` per package (test.yml tees each package's vitest output there;
// the file's first line is the package name).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DB_SKIP_ALLOWLIST, skippedDbFiles } from '../../vitest.db-policy.mjs';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/ci/check-db-skips.mjs <log dir>');
  process.exit(2);
}

const files = readdirSync(dir).filter((f) => f.endsWith('.log'));
console.log(`[check-db-skips] scanning ${files.length} package log(s) in ${dir} for skipped |db| files...`);
const bad = [];
let allowed = 0;
for (const f of files) {
  const text = readFileSync(join(dir, f), 'utf8');
  const pkg = text.split('\n', 1)[0].trim() || f;
  for (const file of skippedDbFiles(text)) {
    const key = `${pkg} ${file}`;
    if (DB_SKIP_ALLOWLIST[key]) {
      allowed++;
      console.log(`[check-db-skips] allowed skip: ${key} (${DB_SKIP_ALLOWLIST[key]})`);
    } else {
      bad.push(key);
    }
  }
}

if (bad.length > 0) {
  console.error(`[check-db-skips] ${bad.length} |db| test file(s) were skipped in CI:`);
  for (const k of bad) console.error(`  ${k}`);
  console.error(
    'Every DB suite must run in CI. Give the workflow what the suite needs, or add the file to ' +
      'DB_SKIP_ALLOWLIST in vitest.db-policy.mjs with the reason it cannot run.',
  );
  process.exit(1);
}
console.log(`[check-db-skips] OK: no unexpected skipped |db| files (${allowed} allowlisted).`);
