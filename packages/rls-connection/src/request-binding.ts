import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import { releaseOrgConnection, reserveOrgConnection } from './org-connection.js';

/**
 * The per-request store a service keeps in AsyncLocalStorage. Its global `db` (and `readDb`)
 * proxies route to these instances while they are set. `readDb`/`readReserved` exist only for a
 * service that passes `readClient`.
 */
export interface RequestRlsStore<D> {
  /** The org the reserved connection is bound to, so a nested withOrgBinding for it reuses it. */
  orgId?: string | null;
  db: D | null;
  reserved: postgres.ReservedSql | null;
  readDb?: D | null;
  readReserved?: postgres.ReservedSql | null;
}

/** The two AsyncLocalStorage methods the binding uses (structural, so no node typings needed). */
export interface RlsStorage<S> {
  run<R>(store: S, callback: () => R): R;
  getStore(): S | undefined;
}

/** The logger calls the binding makes (a pino or Fastify logger fits). */
export interface RlsLog {
  info(msg: string): void;
  warn(obj: object, msg: string): void;
}

/**
 * What it takes to bind one org onto the service's `db` / `readDb` proxies. Shared by the
 * per-request binding (requestRlsBinding) and the non-request one (withOrgBinding), so both reserve
 * in the same order, under the same read-replica deadline and the same circuit breaker.
 */
export interface OrgBindingOptions<S extends RequestRlsStore<unknown>> {
  /** Service name, for log lines. */
  service: string;
  /** env.BBB_RLS_ENFORCE === true. When false nothing is reserved. */
  enforce: boolean;
  storage: RlsStorage<S>;
  /** The write pool. */
  writeClient: postgres.Sql;
  /**
   * The read pool, for a service with a `readDb` proxy. Omit it when the service has none. When it
   * is the same client as `writeClient` the one reserved connection serves both.
   */
  readClient?: postgres.Sql;
  /**
   * Build the service's drizzle instance on a reserved connection, for example
   * `(conn) => drizzle(conn, { schema })`. The connection it receives already carries the org GUC,
   * transaction support and the pool's options.
   */
  bindDb: (conn: postgres.Sql) => NonNullable<S['db']>;
  /**
   * How long a bind waits to reserve and bind a read-replica connection before it gives up and
   * reads on the write connection (#377). Default 500 ms, far below the pools' 10 s connect_timeout.
   */
  readReserveTimeoutMs?: number;
  /**
   * After a read bind fails or times out, the replica is skipped for this long (reads go to the
   * write connection) before one bind probes it again (#377). Default 30 s.
   */
  readBreakerCooldownMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export interface RequestRlsBindingOptions<S extends RequestRlsStore<unknown>> extends OrgBindingOptions<S> {
  /** The org to bind for this request, or null to bind none (org-gated tables then stay empty). */
  resolveOrgId: (request: FastifyRequest) => string | null | Promise<string | null>;
}

export interface WithOrgBindingOptions<S extends RequestRlsStore<unknown>> extends OrgBindingOptions<S> {
  /** Where breaker transitions are logged. Defaults to the console. */
  log?: RlsLog;
}

export const DEFAULT_READ_RESERVE_TIMEOUT_MS = 500;
export const DEFAULT_READ_BREAKER_COOLDOWN_MS = 30_000;

class ReadReserveTimeout extends Error {
  constructor(ms: number) {
    super(`read connection reserve timed out after ${ms} ms`);
    this.name = 'ReadReserveTimeout';
  }
}

/**
 * Reserve and bind a read connection, but give up after `ms`. A reserve that completes after the
 * deadline is released straight back to its pool, so a slow replica never leaks connections.
 */
async function reserveWithin(
  pool: postgres.Sql,
  orgId: string,
  ms: number,
): Promise<postgres.ReservedSql> {
  const pending = reserveOrgConnection(pool, orgId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadReserveTimeout(ms)), ms);
  });
  try {
    return await Promise.race([pending, deadline]);
  } catch (err) {
    if (err instanceof ReadReserveTimeout) {
      pending.then(
        (late) => releaseOrgConnection(late),
        () => undefined,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read-replica circuit breaker (#377), one per read pool, so every binding of that pool in the
 * process (the request plugin and any engine or background work) shares it. Closed (0): every bind
 * tries the replica. Open (now < openUntil): reads go straight to the write connection. After the
 * cooldown, exactly one bind probes; success closes it, failure re-opens it.
 */
interface ReadBreaker {
  openUntil: number;
  probing: boolean;
}

const readBreakers = new WeakMap<postgres.Sql, ReadBreaker>();

function breakerFor(pool: postgres.Sql): ReadBreaker {
  let b = readBreakers.get(pool);
  if (!b) {
    b = { openUntil: 0, probing: false };
    readBreakers.set(pool, b);
  }
  return b;
}

interface BoundConnections {
  reserved: postgres.ReservedSql;
  readReserved: postgres.ReservedSql | null;
}

/**
 * Reserve the org-bound connections for one unit of work: the replica first, under a short budget
 * and the shared breaker, so a slow or dead replica never holds one of the write pool's
 * connections while it times out (#377); then the write connection.
 */
async function bindOrg(
  opts: OrgBindingOptions<RequestRlsStore<unknown>>,
  orgId: string,
  log: RlsLog,
): Promise<BoundConnections> {
  const { service, writeClient, readClient } = opts;
  const readTimeoutMs = opts.readReserveTimeoutMs ?? DEFAULT_READ_RESERVE_TIMEOUT_MS;
  const cooldownMs = opts.readBreakerCooldownMs ?? DEFAULT_READ_BREAKER_COOLDOWN_MS;
  const now = opts.now ?? Date.now;

  let readReserved: postgres.ReservedSql | null = null;
  if (readClient !== undefined && readClient !== writeClient) {
    const breaker = breakerFor(readClient);
    const open = breaker.openUntil !== 0;
    const skip = open && (now() < breaker.openUntil || breaker.probing);
    if (!skip) {
      if (open) breaker.probing = true;
      try {
        readReserved = await reserveWithin(readClient, orgId, readTimeoutMs);
        if (open) {
          breaker.openUntil = 0;
          log.info(`${service} rls: read replica reachable again; read circuit closed`);
        }
      } catch (err) {
        breaker.openUntil = now() + cooldownMs;
        if (open) {
          log.warn({ err }, `${service} rls: read replica probe failed; read circuit stays open`);
        } else {
          log.warn(
            { err, cooldownMs },
            `${service} rls: read connection bind failed; read circuit open, reads use the write connection`,
          );
        }
      } finally {
        if (open) breaker.probing = false;
      }
    }
  }

  let reserved: postgres.ReservedSql;
  try {
    reserved = await reserveOrgConnection(writeClient, orgId);
  } catch (err) {
    if (readReserved) await releaseOrgConnection(readReserved);
    throw err;
  }
  return { reserved, readReserved };
}

/** Point `store` at the bound connections. */
function fillStore(
  store: RequestRlsStore<unknown>,
  conns: BoundConnections,
  hasRead: boolean,
  bindDb: (conn: postgres.Sql) => unknown,
  orgId: string,
): void {
  store.orgId = orgId;
  store.reserved = conns.reserved;
  store.db = bindDb(conns.reserved);
  if (!hasRead) return;
  if (conns.readReserved) {
    store.readReserved = conns.readReserved;
    store.readDb = bindDb(conns.readReserved);
  } else {
    // Same client, or the replica is unavailable: reads use the (already org-bound) write
    // connection rather than an unbound pool connection that would return empty results as
    // success (issue #106).
    store.readReserved = null;
    store.readDb = store.db;
  }
}

/** Release whatever `store` holds and clear it. */
async function clearStore(store: RequestRlsStore<unknown>, hasRead: boolean): Promise<void> {
  const { reserved, readReserved } = store;
  store.orgId = null;
  store.reserved = null;
  store.db = null;
  if (hasRead) {
    store.readReserved = null;
    store.readDb = null;
  }
  for (const conn of [reserved, readReserved]) {
    if (conn) await releaseOrgConnection(conn);
  }
}

function emptyStore<S extends RequestRlsStore<unknown>>(hasRead: boolean): S {
  return (hasRead
    ? { db: null, reserved: null, readDb: null, readReserved: null }
    : { db: null, reserved: null }) as S;
}

const consoleLog: RlsLog = {
  info: (msg) => console.info(msg),
  warn: (obj, msg) => console.warn(msg, obj),
};

/**
 * Run `fn` with the service's `db` / `readDb` proxies bound to `orgId`, for work that has no
 * request to bind it: engine routes authenticated by a service secret, background runs, sweeps
 * (#453). It is the same binding requestRlsBinding makes for a signed-in request (same reserve
 * order, same read-replica deadline, the same per-pool circuit breaker, the same store shape), so
 * code inside `fn` needs no per-query change.
 *
 * Enforce off (the default): nothing is reserved and `fn` runs on the pools, where app-level
 * organization_id filters scope rows.
 *
 * The connections are held for the whole of `fn`; size the pool for the number of concurrent
 * bindings, and never put a slow outside call (an AI call, an HTTP round-trip) inside one: bind
 * around each database step instead (bulwark-api's extraction engine, #450).
 *
 * Re-entrant: inside a binding (or a request binding) already holding a connection for the same
 * org, `fn` runs on that connection rather than reserving a second one, so a nested helper never
 * waits on the pool while it holds a connection from it (#450).
 */
export async function withOrgBinding<S extends RequestRlsStore<unknown>, T>(
  opts: WithOrgBindingOptions<S>,
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!orgId) throw new Error(`${opts.service}: withOrgBinding called with no organization id`);
  if (!opts.enforce) return fn();
  const outer = opts.storage.getStore();
  if (outer?.reserved && outer.orgId === orgId) return fn();
  const hasRead = opts.readClient !== undefined;
  const conns = await bindOrg(opts as OrgBindingOptions<RequestRlsStore<unknown>>, orgId, opts.log ?? consoleLog);
  const store = emptyStore<S>(hasRead);
  fillStore(store, conns, hasRead, opts.bindDb, orgId);
  try {
    return await opts.storage.run(store, fn);
  } finally {
    await clearStore(store, hasRead);
  }
}

/**
 * Row-level security request binding (#87), shared by every service whose policies read
 * current_setting('app.current_org_id') through a transparent `db` proxy (#365).
 *
 * The GUC must be set on the SAME connection the request's queries run on; with a pool, a
 * standalone set_config(..., true) commits with its own statement and binds nothing. So:
 *   - enforce off (default): the role has BYPASSRLS, app-level `WHERE org_id` filters scope rows,
 *     and nothing is reserved. Throughput and behavior are unchanged.
 *   - enforce on: per request, once the org is known, reserve one write connection (and one read
 *     connection when a separate read replica is configured) with the org bound, and set the store
 *     so the service's proxies route onto them. Released on response, error, or timeout. This pins
 *     one pooled connection per in-flight request; size the pool for peak concurrency.
 *
 * WebSocket upgrades never fire onResponse/onError/onTimeout, so a connection reserved for one
 * would never be released (issue #102). Upgrades are skipped; WS handlers bind org scope
 * per operation instead.
 */
export function requestRlsBinding<S extends RequestRlsStore<unknown>>(
  opts: RequestRlsBindingOptions<S>,
): FastifyPluginAsync {
  const { service, enforce, storage, bindDb, resolveOrgId } = opts;
  const hasRead = opts.readClient !== undefined;

  return fp(async (fastify: FastifyInstance) => {
    if (!enforce) {
      fastify.log.info(
        { enforce: false },
        `${service} rls plugin registered (advisory mode, BYPASSRLS; org GUC not bound - app-level filters enforce)`,
      );
      return;
    }

    // A mutable store for the WHOLE request lifecycle. The callback-style onRequest hook runs the
    // rest of the request inside storage's async context, so the store populated in preHandler is
    // visible to the route handler and to the release hooks.
    fastify.addHook('onRequest', (_request, _reply, done) => {
      storage.run(emptyStore<S>(hasRead), done);
    });

    fastify.addHook('preHandler', async (request: FastifyRequest) => {
      if (request.headers.upgrade?.toLowerCase() === 'websocket') return;
      // Widened view: the store's db type is the service's own; here it is only moved around.
      const store = storage.getStore() as RequestRlsStore<unknown> | undefined;
      if (!store || store.reserved) return;

      const orgId = await resolveOrgId(request);
      if (!orgId) return;

      const log: RlsLog = {
        info: (msg) => fastify.log.info(msg),
        warn: (obj, msg) => request.log.warn(obj, msg),
      };
      const conns = await bindOrg(opts as OrgBindingOptions<RequestRlsStore<unknown>>, orgId, log);
      fillStore(store, conns, hasRead, bindDb, orgId);
    });

    const release = async (): Promise<void> => {
      const store = storage.getStore() as RequestRlsStore<unknown> | undefined;
      if (store) await clearStore(store, hasRead);
    };

    fastify.addHook('onResponse', release);
    fastify.addHook('onError', release);
    fastify.addHook('onTimeout', release);

    fastify.log.info(
      { enforce: true },
      `${service} rls plugin registered (NOBYPASSRLS enforce mode; per-request reserved connection binds app.current_org_id)`,
    );
  });
}
