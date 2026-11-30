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
// This guard fails when either appears anywhere else in service source, and (#513) on any BullMQ
// getJobs / getJobCounts call outside the home, since a partial state list is the real defect and
// no pattern for a list can see one passed in a variable. Test files are skipped:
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
// A list of job states that holds both 'delayed' and 'waiting-children', in either order, is a
// live-state list.
const LIVE_STATES_PATTERNS = [
  /\bLIVE_JOB_STATES\s*=/,
  /\[[^\]]*['"`]delayed['"`][^\]]*['"`]waiting-children['"`][^\]]*\]|\[[^\]]*['"`]waiting-children['"`][^\]]*['"`]delayed['"`][^\]]*\]/s,
];
// #513: the patterns above only match a COMPLETE copy of the canonical list, but the copy that
// caused #464 and #500 was an incomplete one (`getJobs(['waiting', 'active'])` treats a deferring
// job in `delayed` as dead). Any BullMQ state query outside the home is therefore an offender,
// whatever list it passes, literal or variable.
const STATE_QUERY = /\.getJob(?:s|Counts)\s*(?:\?\.)?\(/;

/**
 * Callers outside the home that may query job states with their own list, each with the reason.
 * Key: repo-relative path with forward slashes. Empty: the only caller is the home today. An
 * admin listing UI that wants, say, only `failed` jobs is the kind of entry that belongs here.
 */
const STATE_QUERY_ALLOWLIST = new Map([]);

/** The live-state offences in one non-home, non-test source file. */
export function liveStateOffences(rel, text) {
  const out = [];
  for (const re of LIVE_STATES_PATTERNS) if (re.test(text)) out.push(`${rel} (${re.source})`);
  if (STATE_QUERY.test(text) && !STATE_QUERY_ALLOWLIST.has(rel.split(sep).join('/'))) {
    out.push(`${rel} (queries BullMQ job states with getJobs/getJobCounts)`);
  }
  return out;
}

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

test('the live-state check recognises partial, reordered and variable state queries (#513)', () => {
  const offences = (text) => liveStateOffences('x.ts', text).length;
  // No waiting-children.
  assert.ok(offences("const jobs = await queue.getJobs(['waiting', 'active', 'delayed']);") > 0);
  // No delayed: the exact #464 defect.
  assert.ok(offences("const jobs = await queue.getJobs(['waiting', 'active']);") > 0);
  // Reversed order, not passed to getJobs here.
  assert.ok(offences("const states = ['waiting-children', 'delayed', 'waiting', 'active'];") > 0);
  // A state list held in a variable (from another module) and passed in.
  assert.ok(offences('const jobs = await queue.getJobs(states);') > 0);
  assert.ok(offences('const counts = await queue?.getJobCounts("waiting");') > 0);
  assert.ok(offences('const counts = await queue.getJobCounts?.();') > 0);
  // The canonical order is still caught, and the shared helper is not.
  assert.ok(offences("const s = ['waiting', 'active', 'delayed', 'waiting-children'];") > 0);
  assert.equal(offences('const keys = await liveJobKeys(queue, toKey);'), 0);
  assert.equal(offences('const job = await queue.getJob(id);'), 0);
});

test('no live-job-state list or job-state query outside packages/shared/src/job-queue.ts', () => {
  const offenders = [];
  for (const { file, rel } of sourceFiles()) {
    if (rel === LIVE_STATES_HOME || isTestFile(rel)) continue;
    offenders.push(...liveStateOffences(rel, readFileSync(file, 'utf8')));
  }
  assert.deepEqual(
    offenders,
    [],
    `Use LIVE_JOB_STATES / liveJobKeys from @bigbluebam/shared/job-queue instead (or add a reasoned STATE_QUERY_ALLOWLIST entry):\n${offenders.join('\n')}`,
  );
});

test('every STATE_QUERY_ALLOWLIST entry still queries job states', () => {
  const stale = [];
  for (const [path, reason] of STATE_QUERY_ALLOWLIST) {
    assert.ok(reason.length > 20, `${path} needs a reason`);
    let text = '';
    try {
      text = readFileSync(join(ROOT, ...path.split('/')), 'utf8');
    } catch {
      // missing file: stale
    }
    if (!STATE_QUERY.test(text)) stale.push(path);
  }
  assert.deepEqual(stale, [], `allowlisted files that no longer query job states (delete them): ${stale.join(', ')}`);
});

test('the guard still sees both homes (a moved file must move this guard too)', () => {
  const deferral = readFileSync(join(ROOT, DEFERRAL_HOME), 'utf8');
  assert.ok(DEFERRAL_PATTERNS.every((re) => re.test(deferral)), `${DEFERRAL_HOME} no longer defers jobs`);
  const live = readFileSync(join(ROOT, LIVE_STATES_HOME), 'utf8');
  assert.ok(LIVE_STATES_PATTERNS.every((re) => re.test(live)), `${LIVE_STATES_HOME} no longer defines the live states`);
  assert.ok(STATE_QUERY.test(live), `${LIVE_STATES_HOME} no longer queries the live states`);
});
