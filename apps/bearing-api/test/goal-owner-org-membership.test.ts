// goal.service accepts as goal owner any active member of the goal's org
// (an organization_memberships row), whatever their home org (users.org_id)
// is, and refuses a user who is not a member.
//
// The db mock emulates the WHERE clause on the queried table: column
// equality predicates on the FROM table, and the membership predicate
// (om_member.org_id = $n) against the organization_memberships rows.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const GOAL_B = '00000000-0000-4000-8000-0000000018b1';
const MULTI_ORG_USER = '00000000-0000-4000-8000-0000000018c1';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: vi.fn(),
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
    MCP_INTERNAL_URL: 'http://mcp-server:3001',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

const TABLES: Record<string, Array<Record<string, unknown>>> = {};

function resetTables(memberships: Array<Record<string, unknown>>) {
  TABLES.bearing_goals = [{ id: GOAL_B, organization_id: ORG_B, title: 'Org B goal', owner_id: null }];
  TABLES.users = [
    { id: MULTI_ORG_USER, org_id: ORG_A, is_active: true, display_name: 'Multi', avatar_url: null },
  ];
  TABLES.organization_memberships = memberships;
}

const dialect = new PgDialect();

function emulatedChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  let where: unknown;
  const rows = () => {
    let out = TABLES[table] ?? [];
    if (!where) return out;
    let q: { sql: string; params: unknown[] };
    try {
      q = dialect.sqlToQuery(where as never);
    } catch {
      return out;
    }
    const re = /"(\w+)"\."(\w+)" = \$(\d+)/g;
    for (const m of q.sql.matchAll(re)) {
      const [, t, col, n] = m;
      if (t !== table) continue;
      const v = q.params[Number(n) - 1];
      out = out.filter((r) => !(col! in r) || r[col!] === v);
    }
    const member = /om_member\.org_id = \$(\d+)/.exec(q.sql);
    if (member && table === 'users') {
      const orgId = q.params[Number(member[1]) - 1];
      out = out.filter((r) =>
        (TABLES.organization_memberships ?? []).some((om) => om.user_id === r.id && om.org_id === orgId),
      );
    }
    return out;
  };
  obj.from = vi.fn((t: unknown) => {
    try {
      table = getTableName(t as never);
    } catch {
      table = '';
    }
    return obj;
  });
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'offset', 'limit']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function writeChain() {
  const obj: Record<string, unknown> = {};
  for (const m of ['values', 'set', 'where']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => [{ ...TABLES.bearing_goals![0], owner_id: MULTI_ORG_USER }]);
  obj.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  return obj;
}

describe('bearing goal owner must be a member of the goal org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.mockSelect.mockImplementation(() => emulatedChain());
    h.mockUpdate.mockImplementation(() => writeChain());
  });

  it('lets an org B member whose home org is A own an org B goal', async () => {
    resetTables([
      { user_id: MULTI_ORG_USER, org_id: ORG_A, is_default: true },
      { user_id: MULTI_ORG_USER, org_id: ORG_B, is_default: false },
    ]);
    const { updateGoal } = await import('../src/services/goal.service.js');
    const goal = await updateGoal(GOAL_B, { owner_id: MULTI_ORG_USER } as never, ORG_B);
    expect((goal as { owner_id: string }).owner_id).toBe(MULTI_ORG_USER);
  });

  it('refuses a user who is not a member of org B', async () => {
    resetTables([{ user_id: MULTI_ORG_USER, org_id: ORG_A, is_default: true }]);
    const { updateGoal } = await import('../src/services/goal.service.js');
    await expect(
      updateGoal(GOAL_B, { owner_id: MULTI_ORG_USER } as never, ORG_B),
    ).rejects.toThrow('owner_id must reference an active user in the same organization');
  });
});
