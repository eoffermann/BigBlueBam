#!/usr/bin/env node
// Deploy catalog guard for internal service addresses.
//
// One fact: every address a service's code reads must reach that service on
// Railway, and every service that calls another carries the internal secret
// (INTERNAL_SERVICE_SECRET; see INTERNAL_SECRET_KEY below). In code, each address is an env key with a Docker Compose fallback
// (`process.env.BOOK_API_INTERNAL_URL ?? 'http://book-api:4012'`, or an env.ts
// `.default('http://api:4000')`). Those fallback hosts resolve only inside
// Compose. On Railway the key must be set, and the deploy reconcile sets a key
// only when the service's entry in scripts/deploy/shared/services.mjs lists it
// AND scripts/deploy/shared/env-hints.mjs gives it a value. A gap anywhere in
// that chain means calls go to a host that does not exist, usually with the
// error swallowed (Bolt events lost, calendar sync refused, huddles refused).
//
// Static mode (default, run in lint): scans apps/<app>/src for every such read
// and fails when the key is missing from the app's catalog entry, has no
// env-hints value, or its env-hints value is itself a Docker-only host.
//
// Live mode (--live): additionally reads key NAMES (never values) of each
// Railway service with the Railway CLI and fails when a key the code reads is
// unset there. Needs a Railway-linked checkout and `railway login`; from a
// worktree that is not linked, set RAILWAY_LINKED_DIR to a linked checkout.
//
// Boot check: the same per-service key list is written to
// packages/shared/src/internal-address-keys.generated.ts, which each service
// checks at boot on Railway (@bigbluebam/shared/internal-addresses: loud error
// log plus a failing internal_addresses readiness check). Static mode fails
// when that file is out of date; `--write` (pnpm gen:internal-urls) rewrites it.
//
// Exit 1 on any gap.

import { readdirSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Keys whose target is not deployed on Railway, with the reason.
export const EXEMPT_KEYS = {
  VOICE_AGENT_URL: 'voice-agent is not deployed on Railway (placeholder service)',
};

// Bolt: services publish through publishBoltEvent (packages/shared), which reads
// BOLT_API_INTERNAL_URL and otherwise falls back to http://bolt-api:4006, so a
// sender needs that key even though the read is in the shared package.
// bolt-api publishes onto its own Redis and needs no address; mcp-server reads
// BOLT_API_URL instead.
const BOLT_ADDRESS_VAR = { 'mcp-server': 'BOLT_API_URL' };
const BOLT_NO_ADDRESS = new Set(['bolt-api']);
const SENDS_BOLT_EVENTS = /publishBoltEvent\s*\(/;

// The internal secret: calls between services carry INTERNAL_SERVICE_SECRET,
// and the receiver (the api's permissions resolver, Bolt ingest) refuses a
// caller without it. Code reads it with an empty fallback, so a service that
// lacks it fails at the receiving end (permission checks answer 503, Bolt
// events 401). Needed by every app whose code (outside env.ts) names it, and
// by every Bolt sender (publishBoltEvent reads it in packages/shared).
export const INTERNAL_SECRET_KEY = 'INTERNAL_SERVICE_SECRET';
const NAMES_INTERNAL_SECRET = new RegExp(`\\b${INTERNAL_SECRET_KEY}\\b`);

/** A URL literal whose host has no dot (a Compose service name), or localhost. */
export function isDockerOnlyUrl(url) {
  const m = /^https?:\/\/([^/:?#]+)/i.exec(url);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return host === 'localhost' || !host.includes('.');
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (['node_modules', 'dist', 'test', '__tests__'].includes(entry)) continue;
      yield* sourceFiles(p);
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
      yield p;
    }
  }
}

// `process.env.KEY ?? 'http://host...'`, `process.env.KEY || "http://..."`,
// and `(env as ...).KEY ?? 'http://...'`.
const DIRECT_FALLBACK =
  /(?:process\.env|\benv\b[^.\n]{0,60}?\))\.([A-Z][A-Z0-9_]*)\s*(?:\?\?|\|\|)\s*['"`](https?:\/\/[^'"`]+)['"`]/g;
// env.ts: `KEY: z.string()...default('http://host...')` on one line.
const SCHEMA_DEFAULT = /^\s*([A-Z][A-Z0-9_]*)\s*:\s*z\b[^\n]*?\.default\(\s*['"`](https?:\/\/[^'"`]+)['"`]/gm;

/**
 * Every address key each app's code reads with a Docker-only fallback.
 * Returns Map<app, Map<key, string[] locations>>. env.ts defaults count only
 * when the key is read somewhere else in the app's src (declared-but-unread
 * keys need no value).
 */
export function findAddressReads(appsDir) {
  const out = new Map();
  for (const app of readdirSync(appsDir).sort()) {
    const src = join(appsDir, app, 'src');
    if (!existsSync(src)) continue;
    const files = [...sourceFiles(src)].map((f) => ({ f, body: readFileSync(f, 'utf8') }));
    const reads = new Map();
    const add = (key, where) => {
      if (EXEMPT_KEYS[key]) return;
      if (!reads.has(key)) reads.set(key, []);
      reads.get(key).push(where);
    };
    const rel = (f) => f.slice(appsDir.length + 1).replace(/\\/g, '/');
    for (const { f, body } of files) {
      for (const m of body.matchAll(DIRECT_FALLBACK)) {
        if (isDockerOnlyUrl(m[2])) add(m[1], rel(f));
      }
      if (basename(f) === 'env.ts') {
        for (const m of body.matchAll(SCHEMA_DEFAULT)) {
          if (!isDockerOnlyUrl(m[2])) continue;
          const key = m[1];
          const used = files.some(
            (o) => o.f !== f && new RegExp(`\\b${key}\\b`).test(o.body),
          );
          if (used) add(key, `${rel(f)} (default)`);
        }
      }
    }
    const sendsBolt = files.some(({ body }) => SENDS_BOLT_EVENTS.test(body));
    if (!BOLT_NO_ADDRESS.has(app) && sendsBolt) {
      add(BOLT_ADDRESS_VAR[app] ?? 'BOLT_API_INTERNAL_URL', 'publishBoltEvent (packages/shared)');
    }
    const namesSecret = files.find(
      ({ f, body }) => basename(f) !== 'env.ts' && NAMES_INTERNAL_SECRET.test(body),
    );
    if (namesSecret) add(INTERNAL_SECRET_KEY, rel(namesSecret.f));
    else if (sendsBolt && !BOLT_NO_ADDRESS.has(app)) {
      add(INTERNAL_SECRET_KEY, 'publishBoltEvent (packages/shared)');
    }
    if (reads.size) out.set(app, reads);
  }
  return out;
}

/**
 * Problems in the catalog chain. `catalog` is APP_SERVICES-shaped, `hints` is
 * ENV_HINTS-shaped.
 */
export function findCatalogGaps(reads, catalog, hints) {
  const byName = new Map(catalog.map((s) => [s.name, s]));
  const gaps = [];
  for (const [app, keys] of reads) {
    const svc = byName.get(app);
    if (!svc) {
      // Apps with no deployable entry (e.g. test harnesses) are not deployed.
      continue;
    }
    const listed = new Set([...(svc.env?.required ?? []), ...(svc.env?.optional ?? [])]);
    for (const [key, where] of keys) {
      if (!listed.has(key)) {
        gaps.push(`${app}: reads ${key} (${where[0]}) but its services.mjs entry does not list it`);
      }
      const hint = hints[key];
      if (!hint || typeof hint.value !== 'string') {
        gaps.push(`${app}: reads ${key} but env-hints.mjs has no value for it`);
      } else if (isDockerOnlyUrl(hint.value)) {
        gaps.push(`${app}: env-hints.mjs value for ${key} is a Docker-only host (${hint.value})`);
      }
    }
  }
  return [...new Set(gaps)];
}

export const GENERATED_KEYS_FILE = 'packages/shared/src/internal-address-keys.generated.ts';

const LINE_WIDTH = 100; // biome.json formatter.lineWidth

/**
 * The generated module's source: each deployed service's address keys, sorted,
 * formatted the way biome formats it so `pnpm lint` leaves it alone.
 */
export function renderKeysModule(reads, deployedNames) {
  const lines = [
    '// Generated by scripts/check-internal-urls.mjs (pnpm gen:internal-urls). Do not edit.',
    '//',
    "// The internal service address keys each deployed service's code reads with a",
    '// Docker-only fallback. On Railway every one must be set; the boot check in',
    '// ./internal-addresses.ts reads this list.',
    '',
    'export const INTERNAL_ADDRESS_KEYS: Readonly<Record<string, readonly string[]>> = {',
  ];
  const apps = [...reads.keys()].filter((a) => deployedNames.has(a)).sort();
  for (const app of apps) {
    const name = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(app) ? app : `'${app}'`;
    const keys = [...reads.get(app).keys()].sort().map((k) => `'${k}'`);
    const oneLine = `  ${name}: [${keys.join(', ')}],`;
    if (oneLine.length <= LINE_WIDTH) {
      lines.push(oneLine);
    } else {
      lines.push(`  ${name}: [`, ...keys.map((k) => `    ${k},`), '  ],');
    }
  }
  lines.push('};', '');
  return lines.join('\n');
}

/** Key names set on a Railway service (values are discarded). */
function liveKeyNames(service) {
  const out = execFileSync('railway', ['variables', '--service', service, '--kv'], {
    // The Railway CLI finds the project from the directory it is linked in,
    // so a worktree that is not linked can point at a linked checkout.
    cwd: process.env.RAILWAY_LINKED_DIR || REPO,
    shell: process.platform === 'win32',
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });
  return new Set(out.split('\n').map((l) => l.split('=')[0].trim()).filter(Boolean));
}

async function main() {
  const live = process.argv.includes('--live');
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
  const { APP_SERVICES } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/services.mjs')).href
  );
  const { ENV_HINTS } = await import(
    pathToFileURL(join(REPO, 'scripts/deploy/shared/env-hints.mjs')).href
  );
  const reads = findAddressReads(join(REPO, 'apps'));
  const nKeys = [...reads.values()].reduce((n, m) => n + m.size, 0);
  const gaps = findCatalogGaps(reads, APP_SERVICES, ENV_HINTS);
  const deployed = new Set(APP_SERVICES.map((s) => s.name));

  const generatedPath = join(REPO, GENERATED_KEYS_FILE);
  const want = renderKeysModule(reads, deployed);
  const have = existsSync(generatedPath)
    ? readFileSync(generatedPath, 'utf8').replace(/\r\n/g, '\n')
    : null;
  if (have !== want) {
    if (process.argv.includes('--write')) {
      writeFileSync(generatedPath, want);
      log(`wrote ${GENERATED_KEYS_FILE}`);
    } else {
      gaps.push(
        `${GENERATED_KEYS_FILE} is out of date with the code, so the boot check would miss keys; run pnpm gen:internal-urls`,
      );
    }
  }

  if (live) {
    const apps = [...reads.keys()].filter((a) => deployed.has(a));
    log(`live: reading key names on ${apps.length} Railway services (about 2s each)`);
    for (const app of apps) {
      let names;
      try {
        names = liveKeyNames(app);
      } catch {
        gaps.push(`${app}: could not read its Railway variables (linked checkout? railway login?)`);
        continue;
      }
      const unset = [...reads.get(app).keys()].filter((k) => !names.has(k));
      log(`  ${app}: ${unset.length ? 'UNSET ' + unset.join(', ') : 'all set'}`);
      for (const k of unset) gaps.push(`${app}: ${k} is not set on Railway`);
    }
  }

  if (gaps.length) {
    console.error(
      `check-internal-urls: ${gaps.length} gap(s); calls between services would fail on Railway (Docker-only host, or no internal secret):`,
    );
    for (const g of gaps) console.error(`  - ${g}`);
    console.error(
      'Fix: list the key in the service entry in scripts/deploy/shared/services.mjs and give it a ' +
        'computed value in scripts/deploy/shared/env-hints.mjs' +
        (live ? '; then set it on the Railway service.' : '.'),
    );
    process.exit(1);
  }
  console.log(
    `check-internal-urls: OK (${reads.size} apps read ${nKeys} internal address and secret keys; all in the catalog with Railway values${live ? ' and set on Railway' : ''})`,
  );
  // The deploy modules leave handles open (env-hints pulls in deploy helpers),
  // so end explicitly instead of waiting for the event loop to drain.
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
