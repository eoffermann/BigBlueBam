import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

let _db: ReturnType<typeof drizzle> | null = null;
let _sql: ReturnType<typeof postgres> | null = null;

export function createDb(databaseUrl: string) {
  _sql = postgres(databaseUrl, { max: 10 });
  _db = drizzle(_sql);
  return _db;
}

/**
 * The unbound pool. It carries no app.current_org_id, so under BBB_RLS_ENFORCE=1 with a
 * NOBYPASSRLS role it sees no row of an RLS-protected table (#447). A job that reads or writes
 * one does it through withOrgScope / orgDb (utils/org-scope.ts), never through this.
 */
export function getDb() {
  if (!_db) {
    throw new Error('Database not initialized. Call createDb() first.');
  }
  return _db;
}

/** The postgres.js pool behind getDb(), for utils/org-scope.ts to reserve org-bound connections from. */
export function getPool(): ReturnType<typeof postgres> {
  if (!_sql) {
    throw new Error('Database not initialized. Call createDb() first.');
  }
  return _sql;
}

export async function closeDb() {
  if (_sql) {
    await _sql.end();
    _sql = null;
    _db = null;
  }
}
