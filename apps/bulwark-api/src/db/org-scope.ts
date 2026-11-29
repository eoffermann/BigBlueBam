import { drizzle } from 'drizzle-orm/postgres-js';
import { withOrgBinding } from '@bigbluebam/rls-connection';
import { env } from '../env.js';
import { queryClient, readClient, rlsStorage, schema } from './index.js';

/**
 * Run `fn` with the `db` / `readDb` proxies bound to `orgId` (#432).
 *
 * The rls plugin binds the org of a signed-in request. The internal engine routes carry no
 * session (they authenticate with INTERNAL_SERVICE_SECRET), so under BBB_RLS_ENFORCE=1 with a
 * NOBYPASSRLS role their queries ran with no app.current_org_id and every bulwark_* policy hid
 * every row: extraction answered not_found, the radar found no deadlines, reconcile found no
 * obligations, and each "succeeded" having done nothing. Every engine now does its per-org work
 * inside this scope.
 *
 * It is a binding of withOrgBinding from @bigbluebam/rls-connection (#453), the non-request twin
 * of the requestRlsBinding the rls plugin uses: same reserve order (replica first), same
 * read-replica deadline and the same per-pool circuit breaker (#377), same store, so engine code
 * needs no per-query change. Advisory mode (enforce off) changes nothing: no connection is pinned
 * and app-level organization_id filters scope the rows, as before.
 *
 * The connection is held for the whole of `fn`, so never put a slow outside call (an AI call, an
 * HTTP round-trip) inside one. The extraction engine scopes each database step on its own and
 * holds no connection while it waits on the AI (#450); keep new engine code to the same shape.
 *
 * Re-entrant (withOrgBinding, #450): a call inside a scope already bound to the same org runs on
 * that connection rather than reserving a second one, so a nested helper can never wait on the
 * pool while holding it.
 */
export async function withOrgScope<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  if (!orgId) throw new Error('withOrgScope called with no organization id');
  return withOrgBinding(
    {
      service: 'bulwark-api',
      enforce: env.BBB_RLS_ENFORCE === true,
      storage: rlsStorage,
      writeClient: queryClient,
      readClient,
      bindDb: (conn) => drizzle(conn, { schema }),
    },
    orgId,
    fn,
  );
}
