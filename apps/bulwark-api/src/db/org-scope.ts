import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { releaseOrgConnection, reserveOrgConnection } from '@bigbluebam/rls-connection';
import { env } from '../env.js';
import { queryClient, readClient, readSharesWriteClient, rlsStorage, schema, type RlsStore } from './index.js';

/**
 * Run `fn` with the `db` / `readDb` proxies bound to `orgId` (#432).
 *
 * The rls plugin binds the org of a signed-in request. The internal engine routes carry no
 * session (they authenticate with INTERNAL_SERVICE_SECRET), so under BBB_RLS_ENFORCE=1 with a
 * NOBYPASSRLS role their queries ran with no app.current_org_id and every bulwark_* policy hid
 * every row: extraction answered not_found, the radar found no deadlines, reconcile found no
 * obligations, and each "succeeded" having done nothing. Every engine now does its per-org work
 * inside this scope, which reserves an org-bound connection through @bigbluebam/rls-connection
 * (the one place a connection is reserved, #365) and routes the proxies onto it through the same
 * AsyncLocalStorage store the request plugin uses, so engine code needs no per-query change.
 *
 * Advisory mode (enforce off) changes nothing: no connection is pinned and app-level
 * organization_id filters scope the rows, as before.
 *
 * The connection is held for the whole of `fn`, so never put a slow outside call (an AI call, an
 * HTTP round-trip) inside one. The extraction engine scopes each database step on its own and
 * holds no connection while it waits on the AI (#450); keep new engine code to the same shape.
 *
 * Re-entrant: a call inside a scope already bound to the same org runs on that connection rather
 * than reserving a second one, so a nested helper can never wait on the pool while holding it.
 */
export async function withOrgScope<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  if (!orgId) throw new Error('withOrgScope called with no organization id');
  if (env.BBB_RLS_ENFORCE !== true) return fn();
  const outer = rlsStorage.getStore();
  if (outer?.reserved && outer.orgId === orgId) return fn();

  const reserved = await reserveOrgConnection(queryClient, orgId);
  let readReserved: postgres.ReservedSql | null = null;
  try {
    if (!readSharesWriteClient) {
      // A replica that cannot be reached leaves reads on the org-bound write connection rather
      // than on an unbound pool connection that would answer empty results as success (#106).
      readReserved = await reserveOrgConnection(readClient, orgId).catch(() => null);
    }
    const bound = drizzle(reserved, { schema });
    const store: RlsStore = {
      orgId,
      db: bound,
      reserved,
      readDb: readReserved ? drizzle(readReserved, { schema }) : bound,
      readReserved,
    };
    return await rlsStorage.run(store, fn);
  } finally {
    if (readReserved) await releaseOrgConnection(readReserved);
    await releaseOrgConnection(reserved);
  }
}
