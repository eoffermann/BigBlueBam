// The ONE place the workspace's DB-backed test timeouts live (#385, generalizing bastion-api's #320).
//
// A suite that talks to a real Postgres (a `*.db.test.ts` file, or bastion-api's test/db/) pays for
// seeding through the real schema and for the first test's cold module load. On a loaded Windows
// host or CI runner that takes far longer than vitest's 5 s default (bay-api's routes.db.test.ts
// timed out there with no real failure). A DB test or hook that is merely slow under load must not
// read as a failure; a genuine hang still fails, after this budget.
//
// Every package with DB-backed suites builds its vitest projects through dbTestProjects() (or, for
// a hand-written workspace, imports the two constants). scripts/lib/db-test-timeout-policy.test.mjs
// fails if a package has a DB suite without adopting this module.
//
// It is also the ONE place that decides whether the DB suites may run at all (#466): only against
// a clearly disposable database, never the shared dev database. See dbTestsRefusal().

export const DB_TEST_TIMEOUT_MS = 300_000;
export const DB_HOOK_TIMEOUT_MS = 300_000;

/** The file patterns that mark a suite as DB-backed: `*.db.test.ts`, or anything under test/db/. */
export const DB_TEST_INCLUDE = ['test/**/*.db.test.ts', 'test/db/**/*.test.ts'];

const DEFAULT_EXCLUDE = ['**/node_modules/**', '**/dist/**'];

/** The env vars a DB suite connects through (the seeding superuser and the CI RLS probe role). */
export const DB_URL_ENV_VARS = ['DATABASE_URL', 'RLS_PROBE_DATABASE_URL'];

/** The explicit opt-in for a database whose name does not mark it disposable (CI sets it). */
export const DB_TESTS_OPT_IN_ENV = 'BBB_ALLOW_DB_TESTS';

/** The database name in a postgres URL, or null when it cannot be parsed. */
export function databaseName(url) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
    return name || null;
  } catch {
    return null;
  }
}

/** A database is clearly disposable when its name is `test` or ends in `_test`. */
export function isDisposableDatabaseName(name) {
  return typeof name === 'string' && (name === 'test' || name.endsWith('_test'));
}

/**
 * #466: DB suites seed and delete organizations, and a cleanup bug once left 211 orphan rows in
 * the shared dev database. They run only against a database that is clearly disposable (every
 * configured URL names a `test` / `*_test` database), or when BBB_ALLOW_DB_TESTS=1 says the
 * database is disposable anyway (CI's service container is named `bigbluebam`). Returns null when
 * the DB suites may run, else the reason they are refused. With no URL set the suites skip
 * themselves, so there is nothing to refuse.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function dbTestsRefusal(env = process.env) {
  if (env[DB_TESTS_OPT_IN_ENV] === '1') return null;
  for (const key of DB_URL_ENV_VARS) {
    const url = env[key];
    if (!url) continue;
    const name = databaseName(url);
    if (!isDisposableDatabaseName(name)) {
      return (
        `${key} points at database "${name ?? '<unparseable>'}", which is not a disposable test database. ` +
        `DB suites only run against a database named "test" or "*_test", or with ${DB_TESTS_OPT_IN_ENV}=1 ` +
        'when the database is disposable (CI sets it). They never run against the shared dev database.'
      );
    }
  }
  return null;
}

/** True under CI (GitHub Actions sets CI=true). The one CI test every DB-skip rule here uses. */
export function isCi(env = process.env) {
  return env.CI === 'true' || env.CI === '1';
}

/**
 * #467: a DB suite that needs more than a database (a real MinIO, say) gates itself on extra env
 * vars. Returns true when every var in `required` is set. Otherwise it prints why the suite skips
 * and returns false, except under CI=true, where it throws: a missing var there is a broken
 * workflow, not a skip, and must not turn the suite back into a silent skip.
 *
 * @param {string} label  the suite, for the message (e.g. 'bastion-api/m9-minio')
 * @param {string[]} required  env var names the suite needs
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function dbSuiteEnvReady(label, required, env = process.env) {
  const missing = required.filter((k) => !env[k]);
  if (missing.length === 0) return true;
  const reason = `[${label}] needs ${missing.join(', ')}`;
  if (isCi(env)) throw new Error(`${reason}; under CI this DB suite must run, not skip (#467).`);
  console.warn(`${reason}; SKIPPING.`);
  return false;
}

/**
 * #467: the `|db|` test files vitest reported as skipped in a run's output. Vitest's default
 * reporter prints a skipped file as ` ↓ |db| <path> (N tests | N skipped)`; colors are stripped
 * first because CI output is colored.
 *
 * @param {string} output
 * @returns {string[]}
 */
export function skippedDbFiles(output) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI color escapes
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
  const files = new Set();
  for (const m of plain.matchAll(/↓\s+\|db\|\s+(\S+)/g)) files.add(m[1]);
  return [...files].sort();
}

/**
 * #467: `|db|` files allowed to skip in CI, keyed `<package name> <file path>`, each with the
 * reason. Empty: every DB suite runs in CI. Add an entry only with a reason a reviewer can check.
 *
 * @type {Record<string, string>}
 */
export const DB_SKIP_ALLOWLIST = {};

let refusalReported = false;

/**
 * The db project's include: `include` itself when the DB suites may run, otherwise no files, with
 * the reason printed once so the skip is never silent. Under CI=true a refusal throws instead.
 *
 * @param {string[]} include
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function guardedDbInclude(include, env = process.env) {
  const refusal = dbTestsRefusal(env);
  if (!refusal) return include;
  // CI must run them: a refusal there is a broken workflow, not a skip.
  if (isCi(env)) {
    throw new Error(`[vitest.db-policy] the DB suites would be skipped in CI: ${refusal}`);
  }
  if (!refusalReported) {
    refusalReported = true;
    console.warn(`[vitest.db-policy] SKIPPING the DB suites: ${refusal}`);
  }
  return [];
}

/**
 * Split a package's tests into a `unit` project (its existing options, minus the DB suites) and a
 * `db` project (the same options, only the DB suites, under the DB budget). Pass the package's
 * existing `test` options as `base`; root-only options such as `coverage` stay on the root config.
 * The DB budget always wins over anything in `base` or `db`, so a package cannot quietly lower it.
 *
 * @param {Record<string, unknown>} [base]
 * @param {{ dbInclude?: string[]; db?: Record<string, unknown> }} [opts]
 */
export function dbTestProjects(base = {}, { dbInclude = DB_TEST_INCLUDE, db = {} } = {}) {
  const include = /** @type {string[] | undefined} */ (base.include) ?? ['test/**/*.test.ts'];
  const exclude = /** @type {string[] | undefined} */ (base.exclude) ?? DEFAULT_EXCLUDE;
  return [
    { test: { ...base, name: 'unit', include, exclude: [...exclude, ...dbInclude] } },
    {
      test: {
        ...base,
        ...db,
        name: 'db',
        include: guardedDbInclude(dbInclude),
        exclude,
        testTimeout: DB_TEST_TIMEOUT_MS,
        hookTimeout: DB_HOOK_TIMEOUT_MS,
      },
    },
  ];
}
