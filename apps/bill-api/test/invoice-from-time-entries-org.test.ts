// POST /v1/invoices/from-time-entries (invoice.service.ts
// createInvoiceFromTimeEntries) must not bill another org's project time: no
// org A time entry, task title or member name may end up in an org B invoice.
//
// The db mock emulates the tables: a query whose WHERE (or JOIN) carries org
// B's id only sees org B rows; any other query sees every row. Org A's time
// entries carry their effective org (via project).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const PROJECT_A = '00000000-0000-4000-8000-0000000007a1';
const CLIENT_B = '00000000-0000-4000-8000-0000000007b1';
const CALLER_B = '00000000-0000-4000-8000-0000000000b1';
const ORG_A_USER = '00000000-0000-4000-8000-0000000000a1';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  inserted: [] as unknown[],
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: h.mockUpdate,
    delete: vi.fn(),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
    COOKIE_SECURE: false,
  },
}));

const TABLES: Record<string, Array<Record<string, unknown>>> = {
  time_entries: [
    {
      id: '00000000-0000-4000-8000-00000000e0a1',
      task_id: '00000000-0000-4000-8000-00000000f0a1',
      user_id: ORG_A_USER,
      minutes: 480,
      date: '2026-12-01',
      description: 'Org A merger diligence',
      task_title: 'Org A private task',
      task_project_id: PROJECT_A,
      organization_id: ORG_A,
    },
  ],
  projects: [{ id: PROJECT_A, org_id: ORG_A, name: 'Org A project' }],
  users: [{ id: ORG_A_USER, display_name: 'Alice Orga' }],
  bill_rates: [
    { id: 'rate-b', organization_id: ORG_B, project_id: null, user_id: null, rate_amount: 10000 },
  ],
  bill_clients: [{ id: CLIENT_B, organization_id: ORG_B, name: 'Org B client' }],
  bill_settings: [],
};

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}
function rowOrg(r: Record<string, unknown>): unknown {
  return r.organization_id ?? r.org_id;
}

function emulatedChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  const conds: unknown[] = [];
  const rows = () => {
    const all = TABLES[table] ?? [];
    const p = conds.flatMap(params);
    if (!p.includes(ORG_B)) return all;
    return all.filter((r) => rowOrg(r) === undefined || rowOrg(r) === ORG_B);
  };
  obj.from = vi.fn((t: unknown) => {
    try {
      table = getTableName(t as never);
    } catch {
      table = '';
    }
    return obj;
  });
  obj.innerJoin = vi.fn((_t: unknown, c: unknown) => {
    conds.push(c);
    return obj;
  });
  obj.leftJoin = obj.innerJoin;
  for (const m of ['orderBy', 'groupBy', 'offset', 'limit']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    conds.push(c);
    return obj;
  });
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function writeChain() {
  const obj: Record<string, unknown> = {};
  obj.values = vi.fn((v: unknown) => {
    h.inserted.push(v);
    return obj;
  });
  for (const m of ['set', 'where', 'onConflictDoNothing', 'onConflictDoUpdate']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => [{ id: '00000000-0000-4000-8000-0000000071b1', organization_id: ORG_B }]);
  obj.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  return obj;
}

describe('bill invoice from time entries is org-scoped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.inserted.length = 0;
    h.mockSelect.mockImplementation(() => emulatedChain());
    h.mockInsert.mockImplementation(() => writeChain());
    h.mockUpdate.mockImplementation(() => writeChain());
  });

  it("does not bill another org's project time into the caller's invoice", async () => {
    const { createInvoiceFromTimeEntries } = await import('../src/services/invoice.service.js');

    try {
      await createInvoiceFromTimeEntries(
        { project_id: PROJECT_A, client_id: CLIENT_B, date_from: '2026-11-01', date_to: '2026-12-31' },
        ORG_B,
        CALLER_B,
        { role: 'owner', isSuperuser: false },
      );
    } catch {
      // A 404/400 refusal is the correct outcome; later mock gaps are irrelevant.
    }

    const written = JSON.stringify(h.inserted);
    expect(written).not.toContain('Org A private task');
    expect(written).not.toContain('Alice Orga');
  });
});
