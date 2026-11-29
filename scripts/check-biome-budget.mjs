#!/usr/bin/env node
/**
 * check-biome-budget.mjs (issue #132)
 *
 * Biome rules such as noNonNullAssertion and noExplicitAny are set to `warn`,
 * so `pnpm lint` stays green no matter how many warnings pile up. This script
 * is the ratchet: it runs each workspace package's own Biome lint command with
 * the JSON reporter, counts warnings per package, and compares the counts with
 * the committed baseline in scripts/biome-warning-budget.json.
 *
 *   node scripts/check-biome-budget.mjs           # fail if any package went UP
 *   node scripts/check-biome-budget.mjs --update  # rewrite the baseline to the
 *                                                 # current counts (refuses to
 *                                                 # raise a count unless --allow-increase)
 *
 * When a package's count drops, the check FAILS until the baseline is lowered
 * with --update (issue #150): otherwise a cleanup that is not committed to the
 * baseline leaves headroom that later PRs can silently refill. The PR that
 * removes warnings is the one that commits the lower number.
 * A package with no baseline entry fails until it is added with --update, and a
 * baseline entry that matches no discovered package (renamed, removed, or no
 * longer linted by Biome) fails until --update drops it.
 * A workspace under apps/ or packages/ that holds TypeScript but has no Biome
 * `lint` script fails too (issue #429); there are no exemptions (issue #445).
 * So does one whose Biome lint does not cover every top-level directory that
 * holds TypeScript, test/ included (issue #454).
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = join(ROOT, 'scripts', 'biome-warning-budget.json');
const BIOME_BIN = join(ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
const CONCURRENCY = 6;
const started = Date.now();

const update = process.argv.includes('--update');
const allowIncrease = process.argv.includes('--allow-increase');

function log(msg) {
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  process.stdout.write(`[biome-budget +${secs}s] ${msg}\n`);
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo']);
const isTs = (f) => /\.(ts|tsx|mts|cts)$/.test(f) && !f.endsWith('.d.ts');

/** True when `dir` holds a TypeScript file at any depth (build output and deps excluded). */
function dirHasTypeScript(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && dirHasTypeScript(join(dir, entry.name))) return true;
    } else if (isTs(entry.name)) {
      return true;
    }
  }
  return false;
}

/**
 * The top-level directories of a workspace that hold TypeScript (src/, test/, ...), plus '.'
 * when TypeScript sits at the top level itself (tool config such as vite.config.ts and
 * vitest.workspace.ts is not counted).
 */
export function typeScriptDirs(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && dirHasTypeScript(join(dir, entry.name))) out.push(entry.name);
    } else if (isTs(entry.name) && !/\.(config|workspace)\.[mc]?ts$/.test(entry.name)) {
      if (!out.includes('.')) out.push('.');
    }
  }
  return out.sort();
}

/**
 * The paths a `biome <command> <paths...> [--flags]` script lints, normalized relative to the
 * workspace: './src' -> 'src', '.' or './' -> '' (the whole workspace).
 */
export function lintedPaths(args) {
  return args
    .slice(1)
    .filter((a) => !a.startsWith('-'))
    .map((a) => a.replaceAll('\\', '/').replace(/^\.(\/|$)/, '').replace(/\/+$/, ''));
}

/** The TypeScript directories (from typeScriptDirs) that none of the linted paths cover (#454). */
export function uncoveredDirs(tsDirs, paths) {
  const covers = (p, d) => p === '' || p === d || (d !== '.' && d.startsWith(`${p}/`));
  return tsDirs.filter((d) => !paths.some((p) => covers(p, d)));
}

/**
 * Workspace packages whose `lint` script is a Biome command, plus workspaces missing one, plus
 * workspaces whose Biome lint skips a directory that holds TypeScript (issue #454: every lint was
 * `biome check ./src`, so ~560 test files were never linted while this check passed).
 */
function discoverPackages() {
  const pkgs = [];
  const unlinted = [];
  const partial = [];
  for (const group of ['apps', 'packages']) {
    const base = join(ROOT, group);
    for (const dir of readdirSync(base).sort()) {
      const pj = join(base, dir, 'package.json');
      if (!existsSync(pj)) continue;
      const pkg = JSON.parse(readFileSync(pj, 'utf8'));
      const lint = pkg.scripts?.lint;
      const tsDirs = typeScriptDirs(join(base, dir));
      if (!lint || !/^biome\s/.test(lint)) {
        if (tsDirs.length) unlinted.push(`${group}/${dir}`);
        continue;
      }
      const args = lint.split(/\s+/).slice(1);
      const missed = uncoveredDirs(tsDirs, lintedPaths(args));
      if (missed.length) partial.push(`${group}/${dir} ("${lint}") does not lint: ${missed.join(', ')}`);
      pkgs.push({ name: pkg.name, dir: join(base, dir), args });
    }
  }
  return { pkgs, unlinted, partial };
}

/** Run the package's Biome command with the JSON reporter; resolve to its warning count. */
function countWarnings(pkg) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [BIOME_BIN, ...pkg.args, '--reporter=json', '--max-diagnostics=0'],
      { cwd: pkg.dir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', () => {});
    child.on('error', reject);
    child.on('close', () => {
      const start = out.indexOf('{"summary"');
      if (start < 0) {
        reject(new Error(`${pkg.name}: no Biome JSON summary in output`));
        return;
      }
      try {
        const report = JSON.parse(out.slice(start).trim().split('\n')[0]);
        resolvePromise(report.summary.warnings);
      } catch (e) {
        reject(new Error(`${pkg.name}: could not parse Biome JSON (${e.message})`));
      }
    });
  });
}

async function measureAll(pkgs) {
  const counts = {};
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < pkgs.length) {
      const pkg = pkgs[next++];
      counts[pkg.name] = await countWarnings(pkg);
      done++;
      log(`${String(done).padStart(2)}/${pkgs.length} ${pkg.name}: ${counts[pkg.name]} warning(s)`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));
}

async function main() {
  if (!existsSync(BIOME_BIN)) {
    console.error(`Biome not installed at ${BIOME_BIN}; run pnpm install first.`);
    process.exit(1);
  }
  const { pkgs, unlinted, partial } = discoverPackages();
  // Issue #429: a TypeScript workspace with no Biome lint script silently drops out of CI
  // lint. There is no exemption list (#445 linted the last five): every such workspace fails.
  // Issue #454: so does a lint script that skips a TypeScript directory (test/ above all).
  if (unlinted.length || partial.length) {
    for (const w of unlinted) {
      console.error(`FAIL: ${w} has TypeScript but no Biome "lint" script, so CI never lints it.`);
    }
    for (const w of partial) console.error(`FAIL: ${w}, so CI never lints that TypeScript.`);
    console.error('Lint every TypeScript directory, e.g. "lint": "biome check ./src ./test" (see any apps/* package.json).');
    process.exit(1);
  }
  log(`running Biome in ${pkgs.length} package(s), ${CONCURRENCY} at a time (takes a minute or two)`);
  const current = await measureAll(pkgs);
  const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) : {};

  const increased = [];
  const decreased = [];
  const missing = [];
  for (const [name, count] of Object.entries(current)) {
    if (!(name in baseline)) missing.push(`${name}: ${count}`);
    else if (count > baseline[name]) increased.push(`${name}: ${baseline[name]} -> ${count} (+${count - baseline[name]})`);
    else if (count < baseline[name]) decreased.push(`${name}: ${baseline[name]} -> ${count}`);
  }
  const stale = Object.keys(baseline)
    .filter((name) => !(name in current))
    .map((name) => `${name}: ${baseline[name]}`);
  const total = Object.values(current).reduce((a, b) => a + b, 0);
  const budget = Object.values(baseline).reduce((a, b) => a + b, 0);
  log(`total warnings: ${total} (baseline ${budget})`);

  if (update) {
    if (increased.length && !allowIncrease) {
      console.error('Refusing to raise the baseline for:');
      for (const s of increased) console.error(`  ${s}`);
      console.error('Fix the new warnings, or rerun with --update --allow-increase if raising it is a deliberate decision.');
      process.exit(1);
    }
    // Writing `current` (not a merge) drops stale entries for packages that no longer exist.
    writeFileSync(BASELINE_FILE, `${JSON.stringify(current, null, 2)}\n`);
    for (const s of stale) log(`dropped stale baseline entry ${s}`);
    log(`wrote ${BASELINE_FILE}`);
    return;
  }

  let failed = false;
  if (increased.length) {
    failed = true;
    console.error('FAIL: Biome warnings went up in:');
    for (const s of increased) console.error(`  ${s}`);
    console.error('Fix the new warnings (run `pnpm --filter <package> lint` to see them).');
  }
  if (missing.length) {
    failed = true;
    console.error('FAIL: packages with no entry in scripts/biome-warning-budget.json:');
    for (const s of missing) console.error(`  ${s}`);
    console.error('Add them with: node scripts/check-biome-budget.mjs --update');
  }
  if (stale.length) {
    failed = true;
    console.error('FAIL: baseline entries that match no Biome-linted package (renamed or removed?):');
    for (const s of stale) console.error(`  ${s}`);
    console.error('Drop them with: node scripts/check-biome-budget.mjs --update');
  }
  if (decreased.length) {
    failed = true;
    console.error('FAIL: warnings went down (thank you) but the baseline was not lowered in:');
    for (const s of decreased) console.error(`  ${s}`);
    console.error('Lock in the lower counts in this same change with: node scripts/check-biome-budget.mjs --update');
  }
  if (!failed) log('PASS: no package exceeds its Biome warning budget.');
  process.exit(failed ? 1 : 0);
}

// Run only when invoked as a script, so scripts/lib/biome-lint-coverage.test.mjs can import the
// coverage helpers.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
