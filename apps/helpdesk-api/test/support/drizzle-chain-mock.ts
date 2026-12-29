// Table-aware drizzle chain mock for route tests. Every
// db.select/insert/update/delete chain records the table it touches and
// resolves (when awaited) to whatever the test's resolver returns for that
// call. Raw db.execute(sql`...`) calls expose the flattened SQL text, with
// bound parameters rendered as JSON literals so tests can see which ids a
// query was scoped to.

import { vi } from 'vitest';

export interface DbCall {
  op: 'select' | 'insert' | 'update' | 'delete' | 'execute';
  table: string | null;
  values?: unknown;
  set?: unknown;
  sqlText?: string;
  whereText?: string;
  /** The .orderBy(...) arguments as text, e.g. `created_at,id`. */
  orderText?: string;
  methods: string[];
}

export type Resolver = (call: DbCall) => unknown;

const DRIZZLE_NAME = Symbol.for('drizzle:Name');

export function tableName(t: unknown): string | null {
  if (t && typeof t === 'object' && DRIZZLE_NAME in (t as object)) {
    return String((t as Record<symbol, unknown>)[DRIZZLE_NAME]);
  }
  return null;
}

export function sqlToText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return String(q ?? '');
  return chunks
    .map((c) => {
      if (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)) {
        return ((c as { value: string[] }).value).join('');
      }
      if (c && typeof c === 'object' && 'queryChunks' in (c as object)) return sqlToText(c);
      if (c && typeof c === 'object' && 'encoder' in (c as object) && 'value' in (c as object)) {
        return JSON.stringify((c as { value: unknown }).value);
      }
      if (typeof c === 'string' || typeof c === 'number') return JSON.stringify(c);
      if (c instanceof Date) return JSON.stringify(c.toISOString());
      if (Array.isArray(c)) return c.map((x) => sqlToText({ queryChunks: [x] })).join(',');
      const name = tableName(c);
      if (name) return name;
      if (c && typeof c === 'object' && 'name' in (c as object)) {
        return String((c as { name: unknown }).name);
      }
      return '?';
    })
    .join('');
}

export const state: { resolver: Resolver; calls: DbCall[] } = {
  resolver: () => [],
  calls: [],
};

function chain(call: DbCall): unknown {
  const proxy: unknown = new Proxy(function noop() {}, {
    get(_t, prop) {
      if (prop === 'then') {
        let result: unknown;
        try {
          result = state.resolver(call);
        } catch (err) {
          return (_res: unknown, rej: (e: unknown) => void) => rej(err);
        }
        return (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          Promise.resolve(result).then(res, rej);
      }
      if (prop === 'catch') {
        return () => Promise.resolve();
      }
      if (typeof prop === 'symbol') return undefined;
      return (...args: unknown[]) => {
        call.methods.push(prop);
        if (prop === 'from' && !call.table) call.table = tableName(args[0]);
        if (prop === 'values') call.values = args[0];
        if (prop === 'set') call.set = args[0];
        if (prop === 'where') call.whereText = (call.whereText ?? '') + sqlToText(args[0]);
        if (prop === 'orderBy') call.orderText = args.map((a) => sqlToText(a)).join(',');
        return proxy;
      };
    },
  });
  return proxy;
}

function start(op: DbCall['op'], table: unknown): unknown {
  const call: DbCall = { op, table: tableName(table), methods: [] };
  state.calls.push(call);
  return chain(call);
}

export const db: Record<string, unknown> = {
  select: vi.fn((..._a: unknown[]) => start('select', null)),
  selectDistinct: vi.fn((..._a: unknown[]) => start('select', null)),
  insert: vi.fn((t: unknown) => start('insert', t)),
  update: vi.fn((t: unknown) => start('update', t)),
  delete: vi.fn((t: unknown) => start('delete', t)),
  execute: vi.fn(async (q: unknown) => {
    const call: DbCall = { op: 'execute', table: null, sqlText: sqlToText(q), methods: [] };
    state.calls.push(call);
    return state.resolver(call);
  }),
  transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
};

export function reset(resolver: Resolver): void {
  state.resolver = resolver;
  state.calls.length = 0;
}
