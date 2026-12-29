// Table-aware Drizzle mock for service tests.
//
// Every query chain records a Call (op, table, values, set, where, params)
// and, when awaited, resolves rows chosen by the table it targets. Tests set
// rows per table with setRows(); a function resolver can look at
// `call.params` (every bound value in the WHERE clause) to answer per user
// or per org. Because rows are chosen by table rather than by call order,
// the tests stay valid when the code under test adds or reorders queries.
import { getTableName } from 'drizzle-orm';

export interface Call {
  op: 'select' | 'insert' | 'update' | 'delete' | 'execute';
  table?: string;
  values?: unknown;
  set?: Record<string, unknown>;
  where?: unknown;
  /** Every bound parameter value found in the WHERE clause. */
  params: unknown[];
  /** Row-lock strength passed to .for(), e.g. 'update'. */
  lock?: unknown;
}

type RowsFn = (call: Call) => unknown[];

const state: {
  rows: Record<string, unknown[] | RowsFn>;
  insertImpl: Record<string, RowsFn>;
  updateImpl: Record<string, RowsFn>;
  calls: Call[];
} = { rows: {}, insertImpl: {}, updateImpl: {}, calls: [] };

export const calls = state.calls;

export function resetMockDb(): void {
  state.rows = {};
  state.insertImpl = {};
  state.updateImpl = {};
  state.calls.length = 0;
}

export function setRows(table: string, rows: unknown[] | RowsFn): void {
  state.rows[table] = rows;
}

export function setInsertImpl(table: string, fn: RowsFn): void {
  state.insertImpl[table] = fn;
}

export function setUpdateImpl(table: string, fn: RowsFn): void {
  state.updateImpl[table] = fn;
}

/** Calls that wrote to `table` with the given op. */
export function writes(op: 'insert' | 'update' | 'delete', table: string): Call[] {
  return state.calls.filter((c) => c.op === op && c.table === table);
}

function nameOf(t: unknown): string | undefined {
  if (!t || typeof t !== 'object') return undefined;
  try {
    return getTableName(t as never) || undefined;
  } catch {
    return undefined;
  }
}

// Walk a Drizzle SQL object and collect the values of its bound params.
function collectParams(node: unknown, out: unknown[], seen: WeakSet<object>, depth: number): void {
  if (node === null || node === undefined || depth > 16) return;
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (seen.has(obj)) return;
  seen.add(obj);
  if ('encoder' in obj && 'value' in obj) {
    const v = obj.value;
    if (Array.isArray(v)) out.push(...v);
    else out.push(v);
    return;
  }
  if (Array.isArray(node)) {
    for (const x of node) collectParams(x, out, seen, depth + 1);
    return;
  }
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) {
    for (const c of chunks) collectParams(c, out, seen, depth + 1);
  }
}

function rowsForSelect(call: Call): unknown[] {
  const r = call.table ? state.rows[call.table] : undefined;
  if (!r) return [];
  return typeof r === 'function' ? r(call) : r;
}

function rowsForInsert(call: Call): unknown[] {
  const impl = call.table ? state.insertImpl[call.table] : undefined;
  if (impl) return impl(call);
  const vals = Array.isArray(call.values) ? call.values : [call.values ?? {}];
  return vals.map((v, i) => ({ id: `new-${call.table}-${i}`, ...(v as object) }));
}

function rowsForUpdate(call: Call): unknown[] {
  const impl = call.table ? state.updateImpl[call.table] : undefined;
  if (impl) return impl(call);
  return [{ id: `row-${call.table}`, ...(call.set ?? {}), version: 2 }];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeChain(call: Call, resolve: () => unknown[]): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {};
  const pass = [
    'from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'where', 'limit',
    'orderBy', 'groupBy', 'having', 'offset', 'for', 'values', 'set',
    'onConflictDoUpdate', 'onConflictDoNothing', 'returning', '$dynamic',
  ];
  for (const m of pass) {
    chain[m] = (arg: unknown) => {
      if (m === 'from') call.table = nameOf(arg);
      if (m === 'values') call.values = arg;
      if (m === 'set') call.set = arg as Record<string, unknown>;
      if (m === 'for') call.lock = arg;
      if (m === 'where') {
        call.where = arg;
        collectParams(arg, call.params, new WeakSet(), 0);
      }
      return chain;
    };
  }
  chain.then = (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
    Promise.resolve()
      .then(() => resolve())
      .then(onOk, onErr);
  chain.catch = (onErr: (e: unknown) => unknown) => chain.then(undefined as never, onErr);
  return chain;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const mockDb: any = {
  select: (_fields?: unknown) => {
    const call: Call = { op: 'select', params: [] };
    state.calls.push(call);
    return makeChain(call, () => rowsForSelect(call));
  },
  selectDistinct: (_fields?: unknown) => mockDb.select(_fields),
  insert: (t: unknown) => {
    const call: Call = { op: 'insert', table: nameOf(t), params: [] };
    state.calls.push(call);
    return makeChain(call, () => rowsForInsert(call));
  },
  update: (t: unknown) => {
    const call: Call = { op: 'update', table: nameOf(t), params: [] };
    state.calls.push(call);
    return makeChain(call, () => rowsForUpdate(call));
  },
  delete: (t: unknown) => {
    const call: Call = { op: 'delete', table: nameOf(t), params: [] };
    state.calls.push(call);
    return makeChain(call, () => [{ id: `deleted-${call.table}` }]);
  },
  execute: async () => {
    state.calls.push({ op: 'execute', params: [] });
    return [];
  },
  transaction: async (cb: (tx: unknown) => unknown) => cb(mockDb),
};

export const testEnv = {
  SESSION_TTL_SECONDS: 604800,
  DATABASE_URL: 'postgres://test:test@localhost:5432/test',
  NODE_ENV: 'test',
  PORT: 4000,
  HOST: '0.0.0.0',
  SESSION_SECRET: 'a'.repeat(32),
  REDIS_URL: 'redis://localhost:6379',
  CORS_ORIGIN: 'http://localhost:3000',
  LOG_LEVEL: 'silent',
  RATE_LIMIT_MAX: 100,
  RATE_LIMIT_WINDOW_MS: 60000,
  UPLOAD_MAX_FILE_SIZE: 10485760,
  UPLOAD_ALLOWED_TYPES: 'image/*',
  COOKIE_SECURE: false,
  LOGIN_LOCKOUT_MAX_ATTEMPTS: 5,
  LOGIN_LOCKOUT_WINDOW_SECONDS: 900,
};
