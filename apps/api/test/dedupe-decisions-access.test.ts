import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Who may use the dedupe decision routes, and which pending pairs they see.
// Both routes are for org members and above whatever requireCan decides
// (it is stubbed to allow here, as in warn mode). The pending list keeps a
// pair only when the caller can see both entities; pairs of entity types the
// visibility service cannot check go to org admins only.
//
// The db mock records every query chain. Pending-list reads (the select that
// carries decided_at_key) are answered from `table` like a keyset scan: the
// rows after the cursor row named in the WHERE params, up to .limit(n).
// Every other select takes the next entry of selectQueue.

type Op = { op: string; args: unknown[] };
type Call = { kind: 'select' | 'insert' | 'update' | 'delete'; ops: Op[] };

const { mockDb, selectQueue, calls, table, inserted, checkManyMock, loadViewMock } = vi.hoisted(() => {
  const selectQueue: unknown[][] = [];
  const calls: Call[] = [];
  const table: Array<Record<string, any>> = [];
  const inserted: { rows: unknown[] } = { rows: [] };
  const checkManyMock = vi.fn();
  const loadViewMock = vi.fn();
  function chain(call: Call, result: (call: Call) => unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve()
              .then(() => result(call))
              .then(res, rej);
        }
        return (...args: unknown[]) => {
          call.ops.push({ op: String(prop), args });
          return p;
        };
      },
    });
    return p;
  }
  function start(kind: Call['kind'], args: unknown[]): Call {
    const call: Call = { kind, ops: [{ op: kind, args }] };
    calls.push(call);
    return call;
  }
  const mockDb: any = {
    select: vi.fn((...args: unknown[]) => {
      const call = start('select', args);
      const fields = args[0] as Record<string, unknown> | undefined;
      if (fields && 'decided_at_key' in fields) return chain(call, scanTable);
      const rows = selectQueue.shift() ?? [];
      return chain(call, () => rows);
    }),
    insert: vi.fn((...args: unknown[]) => chain(start('insert', args), () => inserted.rows)),
    update: vi.fn((...args: unknown[]) => chain(start('update', args), () => inserted.rows)),
    delete: vi.fn((...args: unknown[]) => chain(start('delete', args), () => [])),
  };
  return { mockDb, selectQueue, calls, table, inserted, checkManyMock, loadViewMock };
});

const dialect = new PgDialect();

function opArgs(call: Call, op: string): unknown[] | undefined {
  return call.ops.find((o) => o.op === op)?.args;
}

function whereParams(call: Call): unknown[] {
  const where = opArgs(call, 'where')?.[0] as SQL | undefined;
  return where ? dialect.sqlToQuery(where).params : [];
}

/** Keyset scan over `table` (already newest first). */
function scanTable(call: Call): unknown[] {
  const params = whereParams(call);
  const cursorIndex = table.findIndex((r) => params.includes(r.id));
  const n = Number(opArgs(call, 'limit')?.[0] ?? table.length);
  return table.slice(cursorIndex + 1, cursorIndex + 1 + n);
}

function pendingReads(): Call[] {
  return calls.filter(
    (c) => c.kind === 'select' && 'decided_at_key' in ((c.ops[0]!.args[0] as object | undefined) ?? {}),
  );
}

function rowsServed(): number {
  return pendingReads().reduce((n, c) => n + scanTableSizeOf(c), 0);
}

const served = new WeakMap<Call, number>();
function scanTableSizeOf(c: Call): number {
  if (!served.has(c)) served.set(c, scanTable(c).length);
  return served.get(c)!;
}

function entitiesChecked(): number {
  return checkManyMock.mock.calls.reduce((n, [items]) => n + (items as unknown[]).length, 0);
}

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), SESSION_TTL_SECONDS: 604800 },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  // Like the real requireScope: a signed-in session (no API key) passes.
  requireScope: () => async () => undefined,
}));
vi.mock('../src/services/visibility.service.js', () => ({
  SUPPORTED_ENTITY_TYPES: ['bond.contact', 'helpdesk.ticket'],
  loadAskerVisibility: loadViewMock,
}));

import dedupeDecisionsRoutes from '../src/routes/dedupe-decisions.routes.js';

const ORG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const CALLER = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const DECIDER = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
// Entity ids. The caller can see SEEN_*, not HIDDEN_*.
const SEEN_1 = '10000000-0000-4000-8000-000000000001';
const SEEN_2 = '10000000-0000-4000-8000-000000000002';
const SEEN_3 = '10000000-0000-4000-8000-000000000003';
const HIDDEN_1 = '20000000-0000-4000-8000-000000000001';
const OTHER_1 = '30000000-0000-4000-8000-000000000001';
const OTHER_2 = '30000000-0000-4000-8000-000000000002';

let currentUser: Record<string, unknown> | null = null;
let app: FastifyInstance;

function as(role: string) {
  currentUser = { id: CALLER, org_id: ORG, active_org_id: ORG, role, is_superuser: false, api_key_scope: null };
}

let seq = 0;
function row(entity_type: string, id_a: string, id_b: string) {
  seq++;
  const decided_at = new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - seq * 1000);
  return {
    id: `40000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    org_id: ORG,
    entity_type,
    id_a,
    id_b,
    decision: 'needs_review',
    decided_by: DECIDER,
    decided_at,
    decided_at_key: decided_at.toISOString().replace('Z', '000Z'),
    reason: 'same email, different phone',
    confidence_at_decision: null,
    resurface_after: null,
    created_at: decided_at,
  };
}

function cursorFor(r: { id: string; decided_at_key: string }): string {
  return Buffer.from(JSON.stringify({ t: r.decided_at_key, id: r.id }), 'utf8').toString('base64url');
}

function decodeCursor(c: string): { t: string; id: string } {
  return JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
}

/** Visibility: every SEEN_* id is allowed, everything else is not. */
function seenOnly() {
  checkManyMock.mockImplementation(async (entities: Array<{ entity_type: string; entity_id: string }>) =>
    entities.map((e) =>
      e.entity_id.startsWith('10000000')
        ? { allowed: true, reason: 'ok' }
        : { allowed: false, reason: 'not_project_member' },
    ),
  );
  loadViewMock.mockImplementation(async (asker: string) => ({
    asker_user_id: asker,
    is_superuser: false,
    checkMany: checkManyMock,
  }));
}

const body = { entity_type: 'bond.contact', id_a: SEEN_1, id_b: SEEN_2, decision: 'duplicate' };

beforeEach(async () => {
  vi.clearAllMocks();
  // Drop any unused mockResolvedValueOnce so it cannot leak into the next test.
  loadViewMock.mockReset();
  checkManyMock.mockReset();
  selectQueue.length = 0;
  calls.length = 0;
  table.length = 0;
  inserted.rows = [];
  seq = 0;
  seenOnly();
  if (app) await app.close();
  app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    (request as unknown as { user: unknown }).user = currentUser;
  });
  await app.register(dedupeDecisionsRoutes);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

describe('dedupe decision routes are for members and above', () => {
  it.each(['viewer', 'guest'])('a %s cannot record a decision', async (role) => {
    as(role);
    // The rows a successful write would read and return, so only the gate
    // can stop it.
    selectQueue.push([{ kind: 'human' }], []);
    inserted.rows = [row('bond.contact', SEEN_1, SEEN_2)];
    const res = await app.inject({ method: 'POST', url: '/v1/dedupe-decisions', payload: body });
    expect(res.statusCode).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it.each(['viewer', 'guest'])('a %s cannot list pending pairs', async (role) => {
    as(role);
    table.push(row('bond.contact', SEEN_1, SEEN_2));
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(403);
    expect(calls).toHaveLength(0);
    expect(loadViewMock).not.toHaveBeenCalled();
  });

  it('a member can record a decision about entities they can see', async () => {
    as('member');
    selectQueue.push([{ kind: 'human' }], []);
    inserted.rows = [row('bond.contact', SEEN_1, SEEN_2)];
    const res = await app.inject({ method: 'POST', url: '/v1/dedupe-decisions', payload: body });
    expect(res.statusCode).toBe(201);
    expect(calls.filter((c) => c.kind === 'insert')).toHaveLength(1);
  });
});

describe('who may record a decision', () => {
  const HUMAN = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  /** A human decision already stored for (a, b). */
  function priorHumanRow(entity_type: string, a: string, b: string) {
    const [id_a, id_b] = a < b ? [a, b] : [b, a];
    return { ...row(entity_type, id_a, id_b), decided_by: HUMAN, reason: 'checked by hand' };
  }
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/v1/dedupe-decisions', payload });
  const selects = () => calls.filter((c) => c.kind === 'select').length;
  const writes = () => calls.filter((c) => c.kind === 'insert' || c.kind === 'update').length;

  it('a member who cannot see one of the entities gets 404, and the pair is never read', async () => {
    as('member');
    // Kind lookup, then the existing row a successful write would update.
    selectQueue.push([{ kind: 'human' }], [priorHumanRow('bond.contact', SEEN_1, HIDDEN_1)]);
    inserted.rows = [priorHumanRow('bond.contact', SEEN_1, HIDDEN_1)];
    const res = await post({ ...body, id_b: HIDDEN_1 });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(selects()).toBe(1); // the kind lookup only, no existing-row probe
    expect(writes()).toBe(0);
    expect(loadViewMock).toHaveBeenCalledWith(CALLER, ORG);
  });

  it('a member who cannot see the entity that sorts first gets 404 too', async () => {
    as('member');
    // Sorts before every SEEN_* id, so it becomes id_a after canonicalizing.
    const HIDDEN_LOW = '05000000-0000-4000-8000-000000000001';
    selectQueue.push([{ kind: 'human' }], [priorHumanRow('bond.contact', HIDDEN_LOW, SEEN_1)]);
    inserted.rows = [priorHumanRow('bond.contact', HIDDEN_LOW, SEEN_1)];
    const res = await post({ ...body, id_a: SEEN_1, id_b: HIDDEN_LOW });
    expect(res.statusCode).toBe(404);
    expect(selects()).toBe(1);
    expect(writes()).toBe(0);
  });

  it('an agent who cannot see an entity gets 404 and no prior_decision', async () => {
    as('member');
    selectQueue.push(
      [{ kind: 'agent' }],
      [priorHumanRow('bond.contact', SEEN_1, HIDDEN_1)],
      [{ kind: 'human' }],
    );
    const res = await post({ ...body, id_b: HIDDEN_1 });
    expect(res.statusCode).toBe(404);
    expect(res.json().prior_decision).toBeUndefined();
    expect(res.body).not.toContain('checked by hand');
    expect(selects()).toBe(1);
  });

  it('an agent who can see both entities still gets the human prior_decision', async () => {
    as('member');
    selectQueue.push([{ kind: 'agent' }], [priorHumanRow('bond.contact', SEEN_1, SEEN_2)], [{ kind: 'human' }]);
    const res = await post(body);
    expect(res.statusCode).toBe(409);
    expect(res.json().prior_decision.reason).toBe('checked by hand');
  });

  it('a caller the visibility service does not know gets 404', async () => {
    as('member');
    loadViewMock.mockResolvedValueOnce(null);
    selectQueue.push([{ kind: 'human' }], []);
    inserted.rows = [row('bond.contact', SEEN_1, SEEN_2)];
    const res = await post(body);
    expect(res.statusCode).toBe(404);
    expect(writes()).toBe(0);
  });

  it('a human member cannot record a decision for an entity type the visibility service cannot check', async () => {
    as('member');
    selectQueue.push([{ kind: 'human' }], []);
    inserted.rows = [row('other.record', OTHER_1, OTHER_2)];
    const res = await post({ ...body, entity_type: 'other.record', id_a: OTHER_1, id_b: OTHER_2 });
    expect(res.statusCode).toBe(403);
    expect(selects()).toBe(1);
    expect(writes()).toBe(0);
    expect(loadViewMock).not.toHaveBeenCalled();
  });

  it.each([
    ['an org admin', 'admin', 'human'],
    ['an agent account', 'member', 'agent'],
    ['a service account', 'member', 'service'],
  ])('%s can record a decision for an entity type the visibility service cannot check', async (_l, role, kind) => {
    as(role);
    selectQueue.push([{ kind }], []);
    inserted.rows = [row('other.record', OTHER_1, OTHER_2)];
    const res = await post({ ...body, entity_type: 'other.record', id_a: OTHER_1, id_b: OTHER_2 });
    expect(res.statusCode).toBe(201);
    expect(writes()).toBe(1);
  });
});

describe('pending pairs are limited to entities the caller can see', () => {
  const seenPair = () => row('bond.contact', SEEN_1, SEEN_2);
  const halfHiddenPair = () => row('bond.contact', SEEN_3, HIDDEN_1);
  const hiddenTicketPair = () => row('helpdesk.ticket', HIDDEN_1, SEEN_1);
  const uncheckedTypePair = () => row('other.record', OTHER_1, OTHER_2);

  it('a member sees only pairs where both entities are visible to them', async () => {
    as('member');
    table.push(seenPair(), halfHiddenPair(), hiddenTicketPair(), uncheckedTypePair(), seenPair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending.map((p: { id: string }) => p.id)).toEqual([table[0]!.id, table[4]!.id]);
    expect(json.next_cursor).toBeNull();
    // The view is loaded once, for the caller in the active org.
    expect(loadViewMock).toHaveBeenCalledTimes(1);
    expect(loadViewMock).toHaveBeenCalledWith(CALLER, ORG);
    expect(checkManyMock).toHaveBeenCalledTimes(1);
    const [entities] = checkManyMock.mock.calls[0]!;
    // The unchecked type is never sent, and each (type, id) is sent once
    // (SEEN_1 and SEEN_2 appear in two bond.contact pairs).
    expect(entities.some((e: { entity_type: string }) => e.entity_type === 'other.record')).toBe(false);
    const keys = entities.map((e: { entity_type: string; entity_id: string }) => `${e.entity_type}:${e.entity_id}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k: string) => k === `bond.contact:${SEEN_1}`)).toHaveLength(1);
  });

  it('a caller the visibility service does not know gets an empty page', async () => {
    as('member');
    loadViewMock.mockResolvedValueOnce(null);
    table.push(seenPair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pending: [], next_cursor: null });
    expect(pendingReads()).toHaveLength(0);
  });

  it('a member filtering on an entity type the visibility service cannot check gets nothing', async () => {
    as('member');
    table.push(uncheckedTypePair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?entity_type=other.record' });
    expect(res.statusCode).toBe(200);
    expect(res.json().pending).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('an admin sees pairs of entity types the visibility service cannot check', async () => {
    as('admin');
    table.push(seenPair(), halfHiddenPair(), uncheckedTypePair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(200);
    // The admin's checked types still go through visibility.
    expect(res.json().pending.map((p: { id: string }) => p.id)).toEqual([table[0]!.id, table[2]!.id]);
  });

  it('keeps reading pages until the limit is filled, and resumes after the last row read', async () => {
    as('member');
    // A full scan page (50 rows) the caller cannot see, then a visible pair.
    for (let i = 0; i < 50; i++) table.push(halfHiddenPair());
    table.push(seenPair(), halfHiddenPair(), seenPair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?limit=1' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending.map((p: { id: string }) => p.id)).toEqual([table[50]!.id]);
    expect(pendingReads()).toHaveLength(2);
    // Stopped inside page 2: the cursor points at the row returned.
    expect(decodeCursor(json.next_cursor)).toEqual({ id: table[50]!.id, t: table[50]!.decided_at_key });
  });

  it("page 2's WHERE carries page 1's last (decided_at, id)", async () => {
    as('member');
    for (let i = 0; i < 60; i++) table.push(halfHiddenPair());
    table.push(seenPair());
    await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?limit=1' });
    const reads = pendingReads();
    expect(reads.length).toBeGreaterThanOrEqual(2);
    const firstPageLast = table[49]!;
    const page2 = dialect.sqlToQuery(opArgs(reads[1]!, 'where')![0] as SQL);
    expect(page2.params).toContain(firstPageLast.decided_at_key);
    expect(page2.params).toContain(firstPageLast.id);
    expect(page2.sql).toMatch(/\("dedupe_decisions"\."decided_at", "dedupe_decisions"\."id"\) < \(\$\d+::timestamptz, \$\d+::uuid\)/);
    // Page 1 had no cursor condition.
    expect(dialect.sqlToQuery(opArgs(reads[0]!, 'where')![0] as SQL).sql).not.toMatch(/::timestamptz/);
  });

  it('returns no cursor once the rows run out', async () => {
    as('member');
    table.push(seenPair(), halfHiddenPair());
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?limit=5' });
    expect(res.json().pending).toHaveLength(1);
    expect(res.json().next_cursor).toBeNull();
  });

  it('rejects a cursor it did not issue', async () => {
    as('member');
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?cursor=bm90LWEtY3Vyc29y' });
    expect(res.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('the pending scan is bounded per request', () => {
  const hidden = () => row('bond.contact', SEEN_3, HIDDEN_1);

  it.each([
    [undefined, 50],
    [1, 1],
    // A scan page (70) that does not divide the budget (200): the last read is trimmed.
    [70, 70],
    [200, 200],
  ])('limit %s: a member who can see nothing reads at most max(2*limit, 200) rows', async (q, limit) => {
    as('member');
    for (let i = 0; i < 1000; i++) table.push(hidden());
    const url = `/v1/dedupe-decisions/pending${q === undefined ? '' : `?limit=${q}`}`;
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    const budget = Math.max(2 * limit, 200);
    expect(res.json().pending).toEqual([]);
    expect(rowsServed()).toBe(budget);
    expect(entitiesChecked()).toBeLessThanOrEqual(2 * budget);
    expect(loadViewMock).toHaveBeenCalledTimes(1);
    // More rows remain, so the cursor lets the caller keep paging.
    expect(decodeCursor(res.json().next_cursor)).toEqual({
      t: table[budget - 1]!.decided_at_key,
      id: table[budget - 1]!.id,
    });
  });

  it('ten pages of nothing visible return an empty page and a cursor past the input', async () => {
    as('member');
    // Ten full scan pages (500 rows) the caller cannot see, after a cursor row.
    const start = hidden();
    table.push(start);
    for (let i = 0; i < 500; i++) table.push(hidden());
    const input = cursorFor(start);
    const res = await app.inject({ method: 'GET', url: `/v1/dedupe-decisions/pending?cursor=${input}` });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending).toEqual([]);
    expect(json.next_cursor).not.toBeNull();
    expect(json.next_cursor).not.toBe(input);
    // It stopped at the budget (200 rows after the cursor row).
    expect(decodeCursor(json.next_cursor).id).toBe(table[200]!.id);
    // The next request starts where this one stopped.
    calls.length = 0;
    const next = await app.inject({ method: 'GET', url: `/v1/dedupe-decisions/pending?cursor=${json.next_cursor}` });
    expect(next.statusCode).toBe(200);
    expect(whereParams(pendingReads()[0]!)).toContain(table[200]!.id);
    expect(decodeCursor(next.json().next_cursor).id).toBe(table[400]!.id);
  });
});
