// A small in-memory stand-in for bin-api's drizzle `db`, for unit tests that need the asset and
// version rows to behave like Postgres rows without a database (#488, #489). It evaluates each
// WHERE the way Postgres would, from the SQL drizzle renders, for the conjunctions of
// `column = $n` and `column IS NULL` the asset service uses, and throws on anything else so a
// test can never pass because a guard was silently ignored. `hooks.afterUpdate` runs after an
// UPDATE has been applied, which is how a test lands a concurrent request between two statements.
//
// A query runs on the microtask after it is built, so the synchronous builder chain
// (.from().where().limit()) is complete before it executes, and each query runs exactly once.
import { getTableColumns, getTableName, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';

type Row = Record<string, unknown>;
type Fields = Record<string, unknown>;

const dialect = new PgDialect();

function matcher(cond: SQL | undefined): (row: Row) => boolean {
  if (!cond) return () => true;
  const { sql: text, params } = dialect.sqlToQuery(cond);
  const tests = text
    .replace(/[()]/g, '')
    .split(/ and /i)
    .map((clause) => {
      const c = clause.trim();
      const eqm = /"(\w+)" = \$(\d+)$/.exec(c);
      if (eqm) {
        const col = String(eqm[1]);
        const v = params[Number(eqm[2]) - 1];
        return (r: Row) => r[col] === v;
      }
      const nullm = /"(\w+)" is null$/.exec(c);
      if (nullm) {
        const col = String(nullm[1]);
        return (r: Row) => r[col] === null || r[col] === undefined;
      }
      throw new Error(`fake db cannot evaluate: ${c}`);
    });
  return (r) => tests.every((t) => t(r));
}

function columnName(col: unknown): string {
  return (col as { name: string }).name;
}

function pick(row: Row, fields: Fields | undefined): Row {
  if (!fields) return { ...row };
  return Object.fromEntries(Object.entries(fields).map(([k, col]) => [k, row[columnName(col)]]));
}

/** Run `work` on the next microtask, once, after the caller's synchronous builder chain. */
function deferred<T>(work: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(work);
}

export interface UpdateEvent {
  table: string;
  set: Row;
  rows: Row[];
}

export function createFakeDb() {
  const tables = new Map<string, Map<string, Row>>();
  const rowsOf = (t: PgTable): Map<string, Row> => {
    const name = getTableName(t);
    let rows = tables.get(name);
    if (!rows) {
      rows = new Map();
      tables.set(name, rows);
    }
    return rows;
  };
  const hooks: { afterUpdate?: (e: UpdateEvent) => Promise<void> | void } = {};
  const updates: UpdateEvent[] = [];

  /** Seed a row; every column the table declares and `row` omits is NULL, like an INSERT. */
  function seed(t: PgTable, row: Row): Row {
    const full: Row = Object.fromEntries(Object.values(getTableColumns(t)).map((c) => [c.name, null]));
    Object.assign(full, row);
    rowsOf(t).set(String(full.id), full);
    return full;
  }

  const db = {
    select(fields?: Fields) {
      const state: { from?: PgTable; join?: PgTable; where?: SQL; ordered: boolean; limit: number } = {
        ordered: false,
        limit: Number.POSITIVE_INFINITY,
      };
      const run = async () => {
        if (!state.from) throw new Error('fake db: select without from');
        let rows = [...rowsOf(state.from).values()].filter(matcher(state.where));
        if (state.ordered) rows = rows.sort((a, b) => Number(b.version_number) - Number(a.version_number));
        rows = rows.slice(0, state.limit);
        const join = state.join;
        if (join) {
          // getVersion: { version: <versions row>, asset_org: <bin_assets.org_id> }
          const parents = rowsOf(join);
          return rows.map((r) => ({ version: { ...r }, asset_org: parents.get(String(r.asset_id))?.org_id ?? null }));
        }
        return rows.map((r) => pick(r, fields));
      };
      const q = Object.assign(deferred(run), {
        from(t: PgTable) {
          state.from = t;
          return q;
        },
        innerJoin(t: PgTable) {
          state.join = t;
          return q;
        },
        where(c: SQL) {
          state.where = c;
          return q;
        },
        orderBy() {
          state.ordered = true;
          return q;
        },
        limit(n: number) {
          state.limit = n;
          return q;
        },
      });
      return q;
    },
    insert(t: PgTable) {
      return {
        values(v: Row) {
          return {
            async returning() {
              return [{ ...seed(t, v) }];
            },
          };
        },
      };
    },
    update(t: PgTable) {
      return {
        set(s: Row) {
          return {
            where(c: SQL) {
              const done = deferred(async () => {
                const rows = [...rowsOf(t).values()].filter(matcher(c));
                for (const r of rows) Object.assign(r, s);
                // RETURNING reports the rows as this statement wrote them, not as a later
                // statement (a hook) leaves them.
                const written = rows.map((r) => ({ ...r }));
                const event = { table: getTableName(t), set: s, rows: written };
                updates.push(event);
                if (hooks.afterUpdate) await hooks.afterUpdate(event);
                return written;
              });
              return Object.assign(done, {
                returning: (f?: Fields) => done.then((rows) => rows.map((r) => pick(r, f))),
              });
            },
          };
        },
      };
    },
  };

  /** The live row, or a thrown error when the test expected one that does not exist. */
  function row(t: PgTable, id: string): Row {
    const r = rowsOf(t).get(id);
    if (!r) throw new Error(`fake db: no ${getTableName(t)} row ${id}`);
    return r;
  }

  return { db, seed, hooks, updates, row };
}
