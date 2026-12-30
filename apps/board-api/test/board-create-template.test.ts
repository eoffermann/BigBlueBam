// createBoard with a template_id only uses system templates and the caller
// org's own templates. Any other template id answers 404 and nothing from it
// is copied into the new board.
//
// The db mock emulates board_templates: a lookup whose WHERE carries the
// caller's org id only sees system rows and that org's rows; any other
// lookup sees every row.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  insertedValues: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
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
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'devsecret',
    LIVEKIT_URL: 'ws://localhost:7880',
  },
}));

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_B = '00000000-0000-4000-8000-0000000000b1';
const TEMPLATE_A = '00000000-0000-4000-8000-0000000007a1';
const TEMPLATE_B = '00000000-0000-4000-8000-0000000007b1';
const TEMPLATE_SYSTEM = '00000000-0000-4000-8000-0000000007c1';

const TEMPLATES = [
  { id: TEMPLATE_A, org_id: ORG_A, yjs_state: Buffer.from('org-a-scene') },
  { id: TEMPLATE_B, org_id: ORG_B, yjs_state: Buffer.from('org-b-scene') },
  { id: TEMPLATE_SYSTEM, org_id: null, yjs_state: Buffer.from('system-scene') },
];

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}

function templateChain(callerOrg: string) {
  const obj: Record<string, unknown> = {};
  let where: unknown;
  const rows = () => {
    const p = params(where);
    let all = TEMPLATES.filter((t) => p.includes(t.id));
    if (p.includes(callerOrg)) all = all.filter((t) => t.org_id === null || t.org_id === callerOrg);
    return all;
  };
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.limit = vi.fn(() => Promise.resolve(rows()));
  return obj;
}

function insertChain() {
  const obj: Record<string, unknown> = {};
  obj.values = vi.fn((v: Record<string, unknown>) => {
    h.insertedValues.push(v);
    return obj;
  });
  obj.returning = vi.fn(async () => [{ id: 'new-board', ...h.insertedValues.at(-1) }]);
  obj.onConflictDoNothing = vi.fn(() => obj);
  obj.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  return obj;
}

describe('createBoard template_id is limited to system and same-org templates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.insertedValues.length = 0;
    h.mockSelect.mockImplementation(() => templateChain(ORG_B));
    h.mockInsert.mockImplementation(() => insertChain());
  });

  it("refuses another org's template and copies none of its scene", async () => {
    const { createBoard } = await import('../src/services/board.service.js');
    await expect(
      createBoard({ name: 'x', template_id: TEMPLATE_A } as never, USER_B, ORG_B),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.insertedValues).toHaveLength(0);
  });

  it("seeds a board from the caller org's own template", async () => {
    const { createBoard } = await import('../src/services/board.service.js');
    const board = await createBoard({ name: 'x', template_id: TEMPLATE_B } as never, USER_B, ORG_B);
    expect(String(board.yjs_state)).toBe('org-b-scene');
  });

  it('seeds a board from a system template', async () => {
    const { createBoard } = await import('../src/services/board.service.js');
    const board = await createBoard(
      { name: 'x', template_id: TEMPLATE_SYSTEM } as never,
      USER_B,
      ORG_B,
    );
    expect(String(board.yjs_state)).toBe('system-scene');
  });

  it('creates a blank board when no template is given', async () => {
    const { createBoard } = await import('../src/services/board.service.js');
    const board = await createBoard({ name: 'x' } as never, USER_B, ORG_B);
    expect(board.yjs_state ?? null).toBeNull();
  });
});
