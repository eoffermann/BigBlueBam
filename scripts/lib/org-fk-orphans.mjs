// The ONE query for "rows that point at an organization that does not exist" (#466).
//
// Every single-column foreign key to organizations(id) is discovered from pg_constraint (so a new
// app's table is covered the day it lands), and each is counted for rows whose org id is set but
// missing from organizations. A live FK cannot produce such a row; only a path that disabled the
// FK machinery can (session_replication_role = replica, which Bastion's DB test cleanup once used
// and left 211 orphan rows in the shared dev database). Used by the DB guard tests in
// apps/api/test/org-fk-orphans.db.test.ts and bastion-api's db globalSetup teardown. Read-only.

/** Every single-column FK to organizations(id): [{ table, column }], sorted. */
export const ORG_FK_COLUMNS_SQL = `
  SELECT c.conrelid::regclass::text AS table, a.attname AS column
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.contype = 'f'
     AND c.confrelid = 'public.organizations'::regclass
     AND array_length(c.conkey, 1) = 1
   ORDER BY 1, 2`;

/**
 * Rows referencing a missing organization, per FK column: [{ table, column, count }] for every
 * column with at least one. Empty when the database is clean.
 *
 * @param {import('postgres').Sql} sql a postgres.js client
 * @returns {Promise<Array<{ table: string; column: string; count: number }>>}
 */
export async function findOrgFkOrphans(sql) {
  const fks = await sql.unsafe(ORG_FK_COLUMNS_SQL);
  const out = [];
  for (const fk of fks) {
    const col = `"${String(fk.column).replace(/"/g, '""')}"`;
    // fk.table is regclass text, already quoted where it needs to be.
    const [row] = await sql.unsafe(
      `SELECT count(*)::int AS n FROM ${fk.table} t
        WHERE t.${col} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t.${col})`,
    );
    if (row && row.n > 0) out.push({ table: String(fk.table), column: String(fk.column), count: row.n });
  }
  return out;
}

/** How many FK columns the check covers (a guard that covers nothing is not a guard). */
export async function countOrgFkColumns(sql) {
  return (await sql.unsafe(ORG_FK_COLUMNS_SQL)).length;
}
