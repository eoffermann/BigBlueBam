import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { fakeLeaseDb, releasedClaim, type FakeLeaseDb } from './fake-lease-db.js';

// The drizzle `db` the extraction engine sees, over the in-memory claim model (fake-lease-db.ts).
// Each select/insert/update is applied to the fake, rendering the WHERE with the real dialect so
// the claim-token guard on the final contract write is honoured. Shared by the engine's unit
// tests (extraction-claim.test.ts) and the pool-bound test (extraction-pool-bound.test.ts).

const dialect = new PgDialect();

export interface FakeExtractionDb {
  fake: FakeLeaseDb;
  runsInserted: number;
  runUpdates: Array<Record<string, unknown>>;
  contractUpdates: Array<Record<string, unknown>>;
  /** What a select answers (the prior runs); none unless a test sets them. */
  selectRows: unknown[];
  /** Called on every statement, so a test can check where it ran (for example, inside a scope). */
  onStatement: (kind: string) => void;
  /** How many 'running' run rows a dead holder left; the next run's prepare closes them (#452). */
  deadRunningRows: number;
  db: {
    execute(q: unknown): Promise<unknown>;
    select(): unknown;
    insert(t: unknown): unknown;
    update(t: unknown): unknown;
  };
}

export function createFakeExtractionDb(): FakeExtractionDb {
  const self: FakeExtractionDb = {
    fake: fakeLeaseDb(),
    runsInserted: 0,
    runUpdates: [],
    contractUpdates: [],
    selectRows: [],
    onStatement: () => {},
    deadRunningRows: 0,
    db: {
      execute: (q: unknown) => {
        self.onStatement('execute');
        return self.fake.execute(q as SQL);
      },
      select: () => builder('select'),
      insert: (t: unknown) => builder('insert', t),
      update: (t: unknown) => builder('update', t),
    },
  };

  function builder(kind: 'select' | 'insert' | 'update', initialTable?: unknown) {
    const st: { table?: unknown; set?: Record<string, unknown>; where?: SQL; values?: Record<string, unknown> } = {
      table: initialTable,
    };
    const resolve = async (): Promise<unknown[]> => {
      self.onStatement(kind);
      const name: string = st.table ? getTableName(st.table as Parameters<typeof getTableName>[0]) : '';
      if (kind === 'select') return self.selectRows;
      if (kind === 'insert' && name === 'bulwark_extraction_runs') {
        self.runsInserted++;
        return [{ id: `run-${self.runsInserted}` }];
      }
      if (kind === 'insert') return []; // obligations
      if (kind === 'update' && name === 'bulwark_extraction_runs') {
        self.runUpdates.push(st.set ?? {});
        // Closing a dead holder's run (#452) answers the 'running' rows it closed.
        if (typeof st.set?.error === 'string' && st.set.error.startsWith('abandoned:')) {
          const closed = Array.from({ length: self.deadRunningRows }, (_, i) => ({ id: `dead-run-${i + 1}` }));
          self.deadRunningRows = 0;
          return closed;
        }
        // A graceful stop marks its run interrupted (#463); it is no longer 'running', so a
        // successor closes nothing for it.
        if (st.set?.status === 'interrupted') return [{ id: 'interrupted-run' }];
        return [];
      }
      if (kind === 'update' && name === 'bulwark_contracts') {
        self.contractUpdates.push(st.set ?? {});
        const params = st.where ? dialect.sqlToQuery(st.where).params : [];
        const contractId = params[0] as string;
        const cur = self.fake.claims.get(contractId);
        if (!cur || !params.includes(cur.token)) return []; // claim guard
        if (st.set && 'extraction_claim_token' in st.set) {
          const released = releasedClaim(cur);
          // The finalize resets the streak and the confinement (#452, #463).
          if (st.set.extraction_abandon_count === 0 && released.abandonCount !== undefined) released.abandonCount = 0;
          if (st.set.extraction_run_alone === false && released.runAlone !== undefined) released.runAlone = false;
          self.fake.claims.set(contractId, released);
        }
        return [{ id: contractId }];
      }
      return [];
    };
    const api: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'orderBy', 'limit', 'returning', 'onConflictDoNothing']) api[m] = () => api;
    api.from = (t: unknown) => {
      st.table = t;
      return api;
    };
    api.where = (w: SQL) => {
      st.where = w;
      return api;
    };
    api.set = (s: Record<string, unknown>) => {
      st.set = s;
      return api;
    };
    api.values = (v: Record<string, unknown>) => {
      st.values = v;
      return api;
    };
    // biome-ignore lint/suspicious/noThenProperty: a thenable stand-in for a drizzle query builder
    api.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => resolve().then(res, rej);
    api.catch = (rej: (e: unknown) => unknown) => resolve().catch(rej);
    return api;
  }

  return self;
}
