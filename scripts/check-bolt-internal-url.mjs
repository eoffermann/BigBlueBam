#!/usr/bin/env node
// Deploy catalog guard: every service that sends Bolt events must get a Bolt
// address from the deploy reconcile.
//
// Services publish through publishBoltEvent (packages/shared), which reads
// BOLT_API_INTERNAL_URL and otherwise falls back to http://bolt-api:4006.
// That fallback only resolves inside Docker Compose. On Railway the reconcile
// sets BOLT_API_INTERNAL_URL only for services whose catalog entry in
// scripts/deploy/shared/services.mjs lists it, and the publisher discards
// errors, so a missing entry means that service's Bolt events are lost
// with nothing in the logs.
//
// This script finds every app under apps/ whose source sends Bolt events
// and checks that its catalog entry lists the address variable it reads.
// Exit 1 on any gap.

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The variable each app reads for the Bolt address, when it is not the
// shared publisher's BOLT_API_INTERNAL_URL. bolt-api is Bolt itself and
// publishes onto its own Redis, so it needs no address.
const ADDRESS_VAR = { 'mcp-server': 'BOLT_API_URL' };
const NO_ADDRESS_NEEDED = new Set(['bolt-api']);

const SENDS_BOLT_EVENTS = /publishBoltEvent\s*\(|BOLT_API_INTERNAL_URL/;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist' || entry === 'test' || entry === '__tests__')
        continue;
      yield* sourceFiles(p);
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
      yield p;
    }
  }
}

/** Apps under appsDir whose src sends Bolt events. */
export function findBoltSenders(appsDir) {
  const senders = [];
  for (const app of readdirSync(appsDir)) {
    const src = join(appsDir, app, 'src');
    if (!existsSync(src)) continue;
    for (const file of sourceFiles(src)) {
      if (SENDS_BOLT_EVENTS.test(readFileSync(file, 'utf8'))) {
        senders.push(app);
        break;
      }
    }
  }
  return senders.sort();
}

/**
 * Returns one problem string per sender whose catalog entry does not list
 * the Bolt address variable it reads. `catalog` is APP_SERVICES-shaped.
 */
export function findGaps(senders, catalog) {
  const byName = new Map(catalog.map((s) => [s.name, s]));
  const gaps = [];
  for (const app of senders) {
    if (NO_ADDRESS_NEEDED.has(app)) continue;
    const want = ADDRESS_VAR[app] ?? 'BOLT_API_INTERNAL_URL';
    const svc = byName.get(app);
    if (!svc) {
      gaps.push(`${app}: sends Bolt events but has no entry in scripts/deploy/shared/services.mjs`);
      continue;
    }
    const listed = [...(svc.env?.required ?? []), ...(svc.env?.optional ?? [])];
    if (!listed.includes(want)) {
      gaps.push(`${app}: sends Bolt events but its catalog entry does not list ${want}`);
    }
  }
  return gaps;
}

async function main() {
  const { APP_SERVICES } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/services.mjs')).href
  );
  const senders = findBoltSenders(join(REPO, 'apps'));
  const gaps = findGaps(senders, APP_SERVICES);
  if (gaps.length) {
    console.error(
      `check-bolt-internal-url: ${gaps.length} service(s) would lose Bolt events on Railway:`,
    );
    for (const g of gaps) console.error(`  - ${g}`);
    console.error(
      "Add the variable to that service's env.optional in scripts/deploy/shared/services.mjs.",
    );
    process.exit(1);
  }
  console.log(
    `check-bolt-internal-url: OK (${senders.length} apps send Bolt events, all get an address)`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
