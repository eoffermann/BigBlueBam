// Table-aware Drizzle mock for route tests.
//
// Every db.select/insert/update/delete chain records a call (op, table,
// values, set, flattened WHERE text) and, when awaited, resolves rows chosen
// by the table it targets. Tests set rows per table with setRows(); a row
// source can be a function that inspects the call (for example its WHERE
// text) to answer by query shape. Because rows are chosen by table rather
// than by call order, tests stay valid when a route adds or reorders
// queries.
import { getTableName } from 'drizzle-orm';

export interface Call {
  op: 'select' | 'insert' | 'update' | 'delete' | 'execute';
  table?: string;
  values?: unknown;
  set?: Record<string, unknown>;
  whereText: string;
}

type RowsFn = (call: Call) => unknown[];

const state: {
  rows: Record<string, unknown[] | RowsFn>;
  calls: Call[];
} = { rows: {}, calls: [] };

export const calls = state.calls;

export function resetMockDb(): void {
  state.rows = {};
  state.calls.length = 0;
}

export function setRows(table: string, rows: unknown[] | RowsFn): void {
  state.rows[table] = rows;
}

export function writesTo(table: string): Call[] {
  return state.calls.filter(
    (c) => (c.op === 'insert' || c.op === 'update' || c.op === 'delete') && c.table === table,
  );
}

function nameOf(t: unknown): string | undefined {
  if (!t || typeof t !== 'object') return undefined;
  try {
    return getTableName(t as never) || undefined;
  } catch {
    return undefined;
  }
}

/** Flatten a Drizzle SQL expression into text, with bound params inlined. */
export function sqlToText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return String(q ?? '');
  return chunks
    .map((c) => {
      if (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)) {
        return (c as { value: unknown[] }).value.map((v) => String(v)).join('');
      }
      if (c && typeof c === 'object' && 'queryChunks' in (c as object)) return sqlToText(c);
      if (c && typeof c === 'object' && 'encoder' in (c as object) && 'value' in (c as object)) {
        return JSON.stringify((c as { value: unknown }).value);
      }
      if (typeof c === 'string' || typeof c === 'number') return JSON.stringify(c);
      if (Array.isArray(c)) return c.map((x) => sqlToText({ queryChunks: [x] })).join(',');
      const table = nameOf(c);
      if (table) return table;
      if (c && typeof c === 'object' && 'name' in (c as object)) {
        return String((c as { name: unknown }).name);
      }
      return '?';
    })
    .join('');
}

function rowsForSelect(call: Call): unknown[] {
  const r = call.table ? state.rows[call.table] : undefined;
  if (!r) return [];
  return typeof r === 'function' ? r(call) : r;
}

function rowsForInsert(call: Call): unknown[] {
  const vals = Array.isArray(call.values) ? call.values : [call.values ?? {}];
  return vals.map((v, i) => ({ id: `new-${call.table}-${i}`, ...(v as object) }));
}

function rowsForUpdate(call: Call): unknown[] {
  const existing = rowsForSelect(call)[0] as Record<string, unknown> | undefined;
  return [{ id: `row-${call.table}`, ...(existing ?? {}), ...(call.set ?? {}) }];
}

function makeChain(call: Call, resolve: () => unknown[]): any {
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
      if (m === 'where') call.whereText += sqlToText(arg);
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

function start(op: Call['op'], table?: unknown) {
  const call: Call = { op, table: nameOf(table), whereText: '' };
  state.calls.push(call);
  return call;
}

export const mockDb: any = {
  select: (_fields?: unknown) => {
    const call = start('select');
    return makeChain(call, () => rowsForSelect(call));
  },
  selectDistinct: (_fields?: unknown) => mockDb.select(_fields),
  insert: (t: unknown) => {
    const call = start('insert', t);
    return makeChain(call, () => rowsForInsert(call));
  },
  update: (t: unknown) => {
    const call = start('update', t);
    return makeChain(call, () => rowsForUpdate(call));
  },
  delete: (t: unknown) => {
    const call = start('delete', t);
    return makeChain(call, () => rowsForSelect(call).slice(0, 1));
  },
  execute: async () => {
    start('execute');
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
  PUBLIC_URL: 'http://localhost/b3',
  SESSION_SECRET: 'a'.repeat(32),
  REDIS_URL: 'redis://localhost:6379',
  CORS_ORIGIN: 'http://localhost:3000',
  LOG_LEVEL: 'silent',
  RATE_LIMIT_MAX: 100,
  RATE_LIMIT_WINDOW_MS: 60000,
  UPLOAD_MAX_FILE_SIZE: 10485760,
  UPLOAD_ALLOWED_TYPES: 'image/*',
  COOKIE_SECURE: false,
  S3_BUCKET: 'test',
  LOGIN_LOCKOUT_MAX_ATTEMPTS: 5,
  LOGIN_LOCKOUT_WINDOW_SECONDS: 900,
};
