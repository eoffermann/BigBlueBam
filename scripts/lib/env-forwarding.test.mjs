// #511: an operator setting documented in .env.example must actually reach the process that
// reads it, under both deploy paths.
//
// docker-compose.yml has no env_file, so a service sees only the variables its `environment:`
// block names; the Railway adapter provisions only what scripts/deploy/shared/services.mjs lists.
// 2d912f85 documented BIN_PRESIGNED_MAX_FILE_SIZE_BYTES and BIN_AV_SCAN_MAX_BYTES in
// .env.example while neither path forwarded them (nor BIN_AV_SCAN_MODE / CLAMAV_HOST /
// CLAMAV_PORT before them), so setting them in .env silently did nothing.
//
// The fact this test owns: "which variables a service must be given" is derived from the code
// (the keys its src/env.ts schema reads) intersected with what .env.example tells an operator to
// set, never from a hand-kept list. A gap is either forwarded or listed below with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_SERVICES } from '../deploy/shared/services.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// A satellite env.ts declares COOKIE_SECURE but nothing in it reads env.COOKIE_SECURE: only api
// and helpdesk-api issue cookies (their auth routes and CSRF plugins). Those two stay checked.
const COOKIE_SECURE_UNUSED = {
  key: '*:COOKIE_SECURE',
  except: ['api', 'helpdesk-api'],
  reason: 'declared by every satellite env.ts but never read there; only api and helpdesk-api set cookies',
};
// Dead schema keys: declared in env.ts, read nowhere else in the service. Remove them from the
// env.ts rather than forwarding them.
const DEAD_KEYS = [
  ...['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'].map((v) => ({
    key: `bill-api:${v}`,
    reason: 'declared in bill-api env.ts but never read; invoice and reminder mail is sent by the worker',
  })),
  ...['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET', 'S3_REGION'].map((v) => ({
    key: `brief-api:${v}`,
    reason: 'declared in brief-api env.ts but never read; brief-api has no object-storage path',
  })),
];

/**
 * Variables a service reads and .env.example documents, that the service is deliberately NOT
 * given by docker-compose.yml. `key` is `<service>:<VAR>`, or `*:<VAR>` for every service but
 * those in `except`. Each entry needs a reason; an entry that no longer describes a gap fails
 * the stale-entry test, so this list can only shrink.
 */
const COMPOSE_NOT_FORWARDED = [COOKIE_SECURE_UNUSED, ...DEAD_KEYS];

/** Same, for the Railway catalog (scripts/deploy/shared/services.mjs env.required/optional). */
const CATALOG_NOT_LISTED = [
  COOKIE_SECURE_UNUSED,
  ...DEAD_KEYS,
  {
    key: '*:BBB_PERMISSIONS_ENFORCE',
    reason:
      'unset on Railway each service uses its env.ts default (warn on satellites, off on api); a fleet-wide value is a permissions-rollout decision (docs/permissions-overhaul-plan.md), not a forwarding fix',
  },
  {
    key: 'mcp-server:MCP_PORT',
    reason: 'Railway injects PORT, which mcp-server env.ts prefers; MCP_PORT is the compose-only fallback',
  },
];

/** The allowlist entry that covers `<app>:<v>`, if any. */
export function allowlistEntry(list, app, v) {
  return list.find((e) => {
    const [svc, name] = e.key.split(':');
    if (name !== v) return false;
    return svc === '*' ? !(e.except ?? []).includes(app) : svc === app;
  });
}

/** The variable names .env.example documents, set or commented out (`# NAME=`). */
export function documentedNames(envExample) {
  const names = new Set();
  for (const line of envExample.split(/\r?\n/)) {
    const m = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

/**
 * The variable names an env.ts reads: the keys of its zod schema objects (`NAME: z...`, also
 * spread-in shapes) and any direct `process.env.NAME` / `process.env['NAME']` read. Comment
 * lines are skipped so a name mentioned in prose does not count.
 */
export function readNames(envTs) {
  const names = new Set();
  for (const line of envTs.split(/\r?\n/)) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    const key = /^\s*['"]?([A-Z][A-Z0-9_]*)['"]?\s*:/.exec(line);
    if (key) names.add(key[1]);
    for (const m of line.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\])/g)) {
      names.add(m[1] ?? m[2]);
    }
  }
  return names;
}

/** The lines of one top-level compose service, as text (null if there is no such service). */
export function composeServiceBlock(compose, service) {
  const lines = compose.split(/\r?\n/);
  const start = lines.findIndex((l) => l === `  ${service}:`);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

/** True when a compose service block sets NAME, in the map (`NAME: v`) or list (`- NAME=v`) form. */
export function composeForwards(block, name) {
  return new RegExp(`^\\s+(-\\s+)?${name}[:=]`, 'm').test(block);
}

/** Every service with a src/env.ts, and the documented variables that env.ts reads. */
function servicesAndDocumentedReads() {
  const documented = documentedNames(readFileSync(join(ROOT, '.env.example'), 'utf8'));
  const out = [];
  for (const app of readdirSync(join(ROOT, 'apps')).sort()) {
    const envTs = join(ROOT, 'apps', app, 'src', 'env.ts');
    if (!existsSync(envTs)) continue;
    const vars = [...readNames(readFileSync(envTs, 'utf8'))].filter((n) => documented.has(n)).sort();
    out.push({ app, vars });
  }
  return out;
}

test('the parsers read both env.ts and compose shapes', () => {
  const ts = [
    'const s = {',
    "  'S3_BUCKET': z.string(),",
    "  BIN_AV_SCAN_MODE: z.enum(['eicar']).default('eicar'),",
    "  // CLAMAV_HOST: mentioned in prose only",
    "  const x = process.env.WORKER_DOCUMENT_MAX_BYTES ?? process.env['LOG_LEVEL'];",
  ].join('\n');
  assert.deepEqual([...readNames(ts)].sort(), ['BIN_AV_SCAN_MODE', 'LOG_LEVEL', 'S3_BUCKET', 'WORKER_DOCUMENT_MAX_BYTES']);
  assert.deepEqual(
    [...documentedNames('A_ONE=1\n# B_TWO=2\n#C_THREE=\n# prose, not a var\nlower=1')].sort(),
    ['A_ONE', 'B_TWO', 'C_THREE'],
  );
  const compose = [
    'services:',
    '  worker:',
    '    environment:',
    '      CLAMAV_PORT: ${CLAMAV_PORT:-3310}',
    '      - BIN_AV_SCAN_MODE=${BIN_AV_SCAN_MODE:-eicar}',
    '      # CLAMAV_HOST: commented out',
    '  bin-api:',
    '    environment:',
    '      - LOG_LEVEL=info',
  ].join('\n');
  const block = composeServiceBlock(compose, 'worker');
  assert.equal(composeForwards(block, 'CLAMAV_PORT'), true);
  assert.equal(composeForwards(block, 'BIN_AV_SCAN_MODE'), true);
  assert.equal(composeForwards(block, 'CLAMAV_HOST'), false);
  assert.equal(composeForwards(block, 'LOG_LEVEL'), false);
});

test('the derivation finds the services and the #511 variables', () => {
  const byApp = new Map(servicesAndDocumentedReads().map((s) => [s.app, s.vars]));
  assert.ok(byApp.size >= 25, `expected every Node service, found ${byApp.size}`);
  for (const v of ['BIN_AV_SCAN_MAX_BYTES', 'BIN_AV_SCAN_MODE', 'CLAMAV_HOST', 'CLAMAV_PORT']) {
    assert.ok(byApp.get('worker')?.includes(v), `worker should read ${v}`);
  }
  assert.ok(byApp.get('bin-api')?.includes('BIN_PRESIGNED_MAX_FILE_SIZE_BYTES'));
});

test('docker-compose.yml forwards every documented variable a service reads', () => {
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  const missing = [];
  for (const { app, vars } of servicesAndDocumentedReads()) {
    const block = composeServiceBlock(compose, app);
    assert.ok(block, `apps/${app} has a src/env.ts but no docker-compose.yml service named ${app}`);
    for (const v of vars) {
      if (!composeForwards(block, v) && !allowlistEntry(COMPOSE_NOT_FORWARDED, app, v)) missing.push(`${app}:${v}`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `documented in .env.example and read by the service, but its docker-compose.yml environment does not pass it (add \`NAME: \${NAME:-<env.ts default>}\`, or allowlist with a reason): ${missing.join(', ')}`,
  );
});

test('the Railway catalog lists every documented variable a service reads', () => {
  const catalog = new Map(APP_SERVICES.map((s) => [s.name, new Set([...(s.env?.required ?? []), ...(s.env?.optional ?? [])])]));
  const missing = [];
  for (const { app, vars } of servicesAndDocumentedReads()) {
    const listed = catalog.get(app);
    assert.ok(listed, `apps/${app} has a src/env.ts but no APP_SERVICES entry named ${app}`);
    for (const v of vars) {
      if (!listed.has(v) && !allowlistEntry(CATALOG_NOT_LISTED, app, v)) missing.push(`${app}:${v}`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `documented in .env.example and read by the service, but scripts/deploy/shared/services.mjs does not list it for that service: ${missing.join(', ')}`,
  );
});

test('the allowlist matcher honours wildcards and exceptions', () => {
  const list = [{ key: '*:COOKIE_SECURE', except: ['api'], reason: 'x' }, { key: 'bill-api:SMTP_HOST', reason: 'y' }];
  assert.ok(allowlistEntry(list, 'bond-api', 'COOKIE_SECURE'));
  assert.equal(allowlistEntry(list, 'api', 'COOKIE_SECURE'), undefined);
  assert.ok(allowlistEntry(list, 'bill-api', 'SMTP_HOST'));
  assert.equal(allowlistEntry(list, 'bond-api', 'SMTP_HOST'), undefined);
});

test('every allowlist entry has a reason and still covers a real gap', () => {
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  const catalog = new Map(APP_SERVICES.map((s) => [s.name, new Set([...(s.env?.required ?? []), ...(s.env?.optional ?? [])])]));
  const services = servicesAndDocumentedReads();
  const stale = [];
  const check = (label, list, isGap) => {
    for (const entry of list) {
      assert.ok(entry.reason.length > 20, `${entry.key} needs a reason`);
      const covers = services.some(({ app, vars }) => vars.some((v) => isGap(app, v) && allowlistEntry([entry], app, v)));
      if (!covers) stale.push(`${label} ${entry.key}`);
    }
  };
  const blocks = new Map(services.map(({ app }) => [app, composeServiceBlock(compose, app) ?? '']));
  check('compose', COMPOSE_NOT_FORWARDED, (app, v) => !composeForwards(blocks.get(app), v));
  check('catalog', CATALOG_NOT_LISTED, (app, v) => !catalog.get(app)?.has(v));
  assert.deepEqual(stale, [], `allowlist entries that no longer describe a gap (delete them): ${stale.join(', ')}`);
});
