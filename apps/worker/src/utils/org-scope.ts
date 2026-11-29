import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';
import { type RequestRlsStore, withOrgBinding } from '@bigbluebam/rls-connection';
import { getDb, getPool } from './db.js';

/**
 * Org binding for worker jobs (#447).
 *
 * The worker's pool carries no app.current_org_id, so under BBB_RLS_ENFORCE=1 with a NOBYPASSRLS
 * role every read of an RLS-protected table on it sees no row and every write matches none: a job
 * "succeeds" having done nothing (the gap #432 closed inside bulwark-api, burn-api and bursar-api).
 *
 * A job that touches an RLS-protected table does that work inside withOrgScope(orgId, fn), which
 * binds the org through withOrgBinding from @bigbluebam/rls-connection (the one place a connection
 * is reserved and bound, #365, #453), and reads the bound database with orgDb(). orgDb()
 * throws outside a scope, so a query that lost its binding fails loudly instead of reading empty.
 *
 * The binding is unconditional: under the advisory posture (a role that bypasses RLS) it changes
 * no result, and the worker does not read BBB_RLS_ENFORCE, so gating on it would leave the jobs
 * broken the day the role is armed. The connection is held for the whole of fn, so keep slow
 * network calls (AI, object storage) outside the scope where the job allows it.
 *
 * A sweep lists its orgs with listOrgIds and a job that knows only a row id learns its org with
 * resolveOrgId; both run definer functions that return org ids only (migrations 0325, 0371).
 * scripts/lib/worker-rls-org-binding.test.mjs fails when a job queries an RLS-protected table
 * on the unbound pool.
 */

type Db = ReturnType<typeof getDb>;

// The binding store withOrgBinding fills (the same shape every service's request binding uses),
// and, beside it, which org is bound so a nested scope for the same org reuses the connection.
const bindingStorage = new AsyncLocalStorage<RequestRlsStore<Db>>();
const orgIdStorage = new AsyncLocalStorage<string>();

export async function withOrgScope<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  if (!orgId) throw new Error('withOrgScope called with no organization id');
  // Re-entering the org already bound reuses its connection instead of reserving a second one.
  if (orgIdStorage.getStore() === orgId && bindingStorage.getStore()?.db) return fn();
  // withOrgBinding (#453) is the one non-request binding: it reserves an org-bound connection from
  // the worker's pool, runs fn with it in the store, and releases it after.
  return orgIdStorage.run(orgId, () =>
    withOrgBinding(
      {
        service: 'worker',
        enforce: true,
        storage: bindingStorage,
        writeClient: getPool(),
        bindDb: (conn) => drizzle(conn) as unknown as Db,
      },
      orgId,
      fn,
    ),
  );
}

/** The database bound to the current withOrgScope org. Throws outside a scope. */
export function orgDb(): Db {
  const db = bindingStorage.getStore()?.db;
  if (!db) {
    throw new Error('orgDb() called outside withOrgScope: an RLS-protected table needs an org bound (#447)');
  }
  return db;
}

/** The org bound by the enclosing withOrgScope, or null outside one. */
export function currentScopeOrgId(): string | null {
  return bindingStorage.getStore()?.db ? (orgIdStorage.getStore() ?? null) : null;
}

// The definer functions a job may list orgs with. A fixed map, so no caller text reaches SQL.
const ORG_ENUMERATORS = {
  agent_proposal_decided: (actions: string[]) =>
    sql`SELECT agent_proposal_decided_org_ids(ARRAY[${sql.join(
      actions.map((a) => sql`${a}`),
      sql`, `,
    )}]::text[]) AS org_id`,
  agent_webhook_dead_letter: (since: Date) => sql`SELECT agent_webhook_dead_letter_org_ids(${since.toISOString()}::timestamptz) AS org_id`,
  bam_overdue_task: () => sql`SELECT bam_overdue_task_org_ids() AS org_id`,
  banter_scheduled_pending: () => sql`SELECT banter_scheduled_pending_org_ids() AS org_id`,
  basis_engine: () => sql`SELECT basis_engine_org_ids() AS org_id`,
  braid_engine: () => sql`SELECT braid_engine_org_ids() AS org_id`,
} satisfies Record<string, (...args: never[]) => SQL>;

type OrgEnumerators = typeof ORG_ENUMERATORS;

/** The org ids a definer enumerator lists (migration 0371), in a stable order. */
export async function listOrgIds<K extends keyof OrgEnumerators>(
  name: K,
  ...args: Parameters<OrgEnumerators[K]>
): Promise<string[]> {
  const build = ORG_ENUMERATORS[name] as (...a: Parameters<OrgEnumerators[K]>) => SQL;
  const res = await getDb().execute(build(...args));
  const ids = rowsOf<{ org_id: string | null }>(res)
    .map((r) => r.org_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return [...new Set(ids)].sort();
}

// The definer functions a job may resolve one row's org with.
const ORG_RESOLVERS = {
  project: (id: string) => sql`SELECT rls_org_of_project(${id}::uuid) AS org_id`,
  task: (id: string) => sql`SELECT rls_org_of_task(${id}::uuid) AS org_id`,
  agent_webhook_delivery: (id: string) => sql`SELECT agent_webhook_delivery_org_id(${id}::uuid) AS org_id`,
  banter_scheduled_message: (id: string) => sql`SELECT banter_scheduled_message_org_id(${id}::uuid) AS org_id`,
} satisfies Record<string, (id: string) => SQL>;

/** The org that owns one row (migrations 0325, 0371), or null when the row does not exist. */
export async function resolveOrgId(kind: keyof typeof ORG_RESOLVERS, id: string): Promise<string | null> {
  if (!id) return null;
  const res = await getDb().execute(ORG_RESOLVERS[kind](id));
  return rowsOf<{ org_id: string | null }>(res)[0]?.org_id ?? null;
}

function rowsOf<T>(raw: unknown): T[] {
  return (Array.isArray(raw) ? raw : ((raw as { rows?: unknown[] }).rows ?? [])) as T[];
}
