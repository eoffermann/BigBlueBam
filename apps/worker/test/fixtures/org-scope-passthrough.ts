import { vi } from 'vitest';
import { getDb } from '../../src/utils/db.js';

/**
 * A vi.mock stand-in for src/utils/org-scope.js for unit tests that mock src/utils/db.js with a
 * fake database (#447). withOrgScope runs its callback, orgDb() hands back whatever the test's
 * getDb mock returns, and the definer lookups answer `orgId` (or the ids given), so a job's logic
 * runs unchanged against the fake. The real binding is exercised against Postgres by
 * test/jobs-rls-enforce.db.test.ts.
 *
 * Usage (vi.mock is hoisted, so import inside the factory):
 *   vi.mock('../src/utils/org-scope.js', async () =>
 *     (await import('./fixtures/org-scope-passthrough.js')).orgScopePassthrough());
 */
export function orgScopePassthrough(opts: { orgId?: string; orgIds?: string[] } = {}) {
  const orgId = opts.orgId ?? '00000000-0000-4000-8000-0000000000aa';
  return {
    withOrgScope: vi.fn(async <T>(_org: string, fn: () => Promise<T>): Promise<T> => fn()),
    orgDb: vi.fn(() => getDb()),
    currentScopeOrgId: vi.fn(() => orgId),
    listOrgIds: vi.fn(async () => opts.orgIds ?? [orgId]),
    resolveOrgId: vi.fn(async () => orgId),
  };
}
