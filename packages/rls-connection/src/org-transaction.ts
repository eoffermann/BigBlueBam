import type postgres from 'postgres';

/**
 * The transaction form of the org binding (#453): bind app.current_org_id with is_local = true
 * inside one transaction, so the setting dies with the transaction on commit and rollback alike
 * and the pooled connection never carries it. Used by services that scope org work as a
 * transaction (burn-api, bursar-api, bastion-api, apps/api's runInOrgScope) rather than by pinning
 * a connection (withOrgBinding / requestRlsBinding).
 *
 * set_config(..., true) outside a real transaction commits with its own statement and binds
 * nothing, which is why the helpers below open the transaction themselves; bindOrgInTransaction is
 * only for code that is already inside one.
 *
 * scripts/lib/rls-reserved-connection.test.mjs fails if service source sets app.current_org_id
 * itself instead of calling one of these.
 */

export class OrgIdMissingError extends Error {
  constructor(caller: string) {
    super(`${caller} called with no organization id`);
    this.name = 'OrgIdMissingError';
  }
}

/** A drizzle `sql` tag (each service passes its own, as with @bigbluebam/auth-core). */
export type SqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;

/**
 * The part of a drizzle transaction handle the binding uses. Method syntax, so drizzle's own
 * narrower parameter type (its SQL wrapper) is accepted.
 */
export interface DrizzleTxLike {
  execute(query: unknown): Promise<unknown>;
}

/** The part of a drizzle database the binding uses. */
export interface DrizzleTransactional<Tx> {
  transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
}

/**
 * Bind `orgId` for the rest of the drizzle transaction `tx` is part of. Only for code already
 * inside a transaction; prefer withOrgDrizzleTransaction, which opens one.
 */
export async function bindOrgInTransaction(tx: DrizzleTxLike, sql: SqlTag, orgId: string): Promise<void> {
  if (!orgId) throw new OrgIdMissingError('bindOrgInTransaction');
  await tx.execute(sql`select set_config('app.current_org_id', ${orgId}, true)`);
}

/** Run `fn` in a drizzle transaction with `orgId` bound for its duration. */
export async function withOrgDrizzleTransaction<Tx extends DrizzleTxLike, T>(
  db: DrizzleTransactional<Tx>,
  sql: SqlTag,
  orgId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!orgId) throw new OrgIdMissingError('withOrgDrizzleTransaction');
  return db.transaction(async (tx) => {
    await bindOrgInTransaction(tx, sql, orgId);
    return fn(tx);
  });
}

export interface OrgTransactionOptions {
  /** BEGIN READ ONLY. */
  readOnly?: boolean;
}

/**
 * Run `fn` in a postgres.js transaction on `client` with `orgId` bound for its duration.
 *
 * The handle is typed as Sql (the same runtime object as TransactionSql, whose Omit<> type loses
 * the tagged-template call signature under this TypeScript setup).
 */
export async function withOrgTransaction<T>(
  client: postgres.Sql,
  orgId: string,
  fn: (tx: postgres.Sql) => Promise<T>,
  opts: OrgTransactionOptions = {},
): Promise<T> {
  if (!orgId) throw new OrgIdMissingError('withOrgTransaction');
  const body = async (raw: postgres.TransactionSql): Promise<T> => {
    const tx = raw as unknown as postgres.Sql;
    await tx`select set_config('app.current_org_id', ${orgId}, true)`;
    return fn(tx);
  };
  const out = opts.readOnly ? await client.begin('read only', body) : await client.begin(body);
  return out as T;
}
