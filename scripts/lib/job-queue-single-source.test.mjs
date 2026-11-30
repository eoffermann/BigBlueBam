// #504: two BullMQ facts live in exactly one place each.
//
// 1. Deferring a job without spending an attempt (moveToDelayed + DelayedError, with the
//    since/deferrals bookkeeping and the reset at the end of a stretch) is deferJob in
//    apps/worker/src/utils/job-deferral.ts. It was hand-written three times (Bulwark #450/#464,
//    Bastion #326, Burn #500), and the copies were where the bugs were (#464).
// 2. The job states in which a job is still going to run, and the scan for the rows that have
//    one, is LIVE_JOB_STATES / liveJobKeys in packages/shared/src/job-queue.ts, shared by the
//    worker's Bulwark re-drive and burn-api's Burn re-drive.
//
// This guard fails when either appears anywhere else in service source. Test files are skipped:
// they construct a DelayedError or spell out the state list to assert on them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.turbo', 'coverage', '.git']);

const DEFERRAL_HOME = ['apps', 'worker', 'src', 'utils', 'job-deferral.ts'].join(sep);
const LIVE_STATES_HOME = ['packages', 'shared', 'src', 'job-queue.ts'].join(sep);

const DEFERRAL_PATTERNS = [/\bnew\s+DelayedError\s*\(/, /\.moveToDelayed\s*(?:\?\.)?\(/];
// A list of job states that includes 'waiting-children' next to 'delayed' is a live-state list.
const LIVE_STATES_PATTERNS = [/\bLIVE_JOB_STATES\s*=/, /\[[^\]]*['"]delayed['"][^\]]*['"]waiting-children['"][^\]]*\]/s];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (/\.(?:[cm]?[jt]sx?)$/.test(name)) yield full;
  }
}

function isTestFile(rel) {
  return /\.test\.[cm]?[jt]sx?$/.test(rel) || rel.split(sep).includes('test');
}

function sourceFiles() {
  const out = [];
  for (const top of ['apps', 'packages']) {
    for (const file of walk(join(ROOT, top))) out.push({ file, rel: relative(ROOT, file) });
  }
  return out;
}

test('no attempt-free job deferral outside apps/worker/src/utils/job-deferral.ts', () => {
  const offenders = [];
  for (const { file, rel } of sourceFiles()) {
    if (rel === DEFERRAL_HOME || isTestFile(rel)) continue;
    const text = readFileSync(file, 'utf8');
    for (const re of DEFERRAL_PATTERNS) if (re.test(text)) offenders.push(`${rel} (${re.source})`);
  }
  assert.deepEqual(offenders, [], `Use deferJob from apps/worker/src/utils/job-deferral.ts instead:\n${offenders.join('\n')}`);
});

test('no live-job-state list outside packages/shared/src/job-queue.ts', () => {
  const offenders = [];
  for (const { file, rel } of sourceFiles()) {
    if (rel === LIVE_STATES_HOME || isTestFile(rel)) continue;
    const text = readFileSync(file, 'utf8');
    for (const re of LIVE_STATES_PATTERNS) if (re.test(text)) offenders.push(`${rel} (${re.source})`);
  }
  assert.deepEqual(offenders, [], `Use LIVE_JOB_STATES / liveJobKeys from @bigbluebam/shared/job-queue instead:\n${offenders.join('\n')}`);
});

test('the guard still sees both homes (a moved file must move this guard too)', () => {
  const deferral = readFileSync(join(ROOT, DEFERRAL_HOME), 'utf8');
  assert.ok(DEFERRAL_PATTERNS.every((re) => re.test(deferral)), `${DEFERRAL_HOME} no longer defers jobs`);
  const live = readFileSync(join(ROOT, LIVE_STATES_HOME), 'utf8');
  assert.ok(LIVE_STATES_PATTERNS.every((re) => re.test(live)), `${LIVE_STATES_HOME} no longer defines the live states`);
});
