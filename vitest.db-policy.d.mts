// Types for vitest.db-policy.mjs (#385).
export declare const DB_TEST_TIMEOUT_MS: number;
export declare const DB_HOOK_TIMEOUT_MS: number;
export declare const DB_TEST_INCLUDE: string[];
export declare const DB_URL_ENV_VARS: string[];
export declare const DB_TESTS_OPT_IN_ENV: string;
export declare function databaseName(url: string): string | null;
export declare function isDisposableDatabaseName(name: string | null | undefined): boolean;
export declare function dbTestsRefusal(env?: Record<string, string | undefined>): string | null;
export declare function isCi(env?: Record<string, string | undefined>): boolean;
export declare function dbSuiteEnvReady(
  label: string,
  required: string[],
  env?: Record<string, string | undefined>,
): boolean;
export declare function skippedDbFiles(output: string): string[];
export declare const DB_SKIP_ALLOWLIST: Record<string, string>;
export declare function guardedDbInclude(include: string[], env?: Record<string, string | undefined>): string[];
export interface DbTestProject {
  test: Record<string, unknown> & { name: string; include: string[]; exclude: string[] };
}
export declare function dbTestProjects(
  base?: Record<string, unknown>,
  opts?: { dbInclude?: string[]; db?: Record<string, unknown> },
): DbTestProject[];
