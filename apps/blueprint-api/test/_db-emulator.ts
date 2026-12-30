// Small in-memory stand-in for the drizzle db used by the blueprint-api
// route tests. A select keeps a row only when every bound value in its
// WHERE clause (and join conditions) appears among that row's values, so a
// lookup that forgets an org or membership filter shows up as an extra row.
// Inserts, updates and deletes are recorded and answer with a fixed row.
import { vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

export type Row = Record<string, unknown>;

export const state: {
  tables: Record<string, Row[]>;
  inserts: Array<{ table: string; values: unknown }>;
  updates: Array<{ table: string; set: unknown }>;
  deletes: Array<{ table: string }>;
  writeResult: Row[];
} = { tables: {}, inserts: [], updates: [], deletes: [], writeResult: [] };

export function resetState(tables: Record<string, Row[]>) {
  state.tables = tables;
  state.inserts = [];
  state.updates = [];
  state.deletes = [];
  state.writeResult = [];
}

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params.flat();
  } catch {
    return [];
  }
}

function nameOf(t: unknown): string {
  try {
    return getTableName(t as never);
  } catch {
    return '';
  }
}

function selectChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  const conds: unknown[] = [];
  const rows = () => {
    const p = conds.flatMap(params);
    return (state.tables[table] ?? []).filter((r) => {
      const values = Object.values(r);
      return p.every((v) => values.includes(v));
    });
  };
  obj.from = vi.fn((t: unknown) => {
    table = nameOf(t);
    return obj;
  });
  obj.innerJoin = vi.fn((_t: unknown, c: unknown) => {
    conds.push(c);
    return obj;
  });
  obj.leftJoin = obj.innerJoin;
  obj.where = vi.fn((c: unknown) => {
    conds.push(c);
    return obj;
  });
  for (const m of ['orderBy', 'groupBy', 'offset', 'limit']) obj[m] = vi.fn(() => obj);
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function writeChain(kind: 'insert' | 'update' | 'delete', t: unknown) {
  const table = nameOf(t);
  const obj: Record<string, unknown> = {};
  obj.values = vi.fn((v: unknown) => {
    state.inserts.push({ table, values: v });
    return obj;
  });
  obj.set = vi.fn((v: unknown) => {
    state.updates.push({ table, set: v });
    return obj;
  });
  if (kind === 'delete') state.deletes.push({ table });
  for (const m of ['where', 'onConflictDoUpdate', 'onConflictDoNothing']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => state.writeResult);
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(state.writeResult).then(res, rej);
  return obj;
}

export const mockDb = {
  select: vi.fn(() => selectChain()),
  insert: vi.fn((t: unknown) => writeChain('insert', t)),
  update: vi.fn((t: unknown) => writeChain('update', t)),
  delete: vi.fn((t: unknown) => writeChain('delete', t)),
  execute: vi.fn(async () => [{ next_version: 1 }]),
  transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mockDb)),
};

export const testEnv = {
  NODE_ENV: 'test',
  PORT: 4015,
  HOST: '0.0.0.0',
  DATABASE_URL: 'postgres://test:test@localhost:5432/test',
  REDIS_URL: 'redis://localhost:6379',
  SESSION_SECRET: 'a'.repeat(32),
  CORS_ORIGIN: 'http://localhost:3000',
  LOG_LEVEL: 'info',
  RATE_LIMIT_MAX: 100,
  RATE_LIMIT_WINDOW_MS: 60000,
  MCP_INTERNAL_URL: 'http://mcp-server:3001',
  BBB_API_INTERNAL_URL: 'http://api:4000',
  BOLT_API_INTERNAL_URL: 'http://bolt-api:4006',
  INTERNAL_SERVICE_SECRET: 's'.repeat(40),
  COOKIE_SECURE: false,
  PUBLIC_URL: 'http://localhost',
  LAYOUT_INPROCESS_NODE_LIMIT: 200,
  BBB_PERMISSIONS_ENFORCE: 'warn',
};
