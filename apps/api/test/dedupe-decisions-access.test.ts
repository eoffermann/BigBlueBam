import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Who may use the dedupe decision routes, and which pending pairs they see.
// Both routes are for org members and above whatever requireCan decides
// (it is stubbed to allow here, as in warn mode). The pending list keeps a
// pair only when the caller can see both entities; pairs of entity types the
// visibility service cannot check go to org admins only.

const { mockDb, selectQueue, insertSpy, preflightMock } = vi.hoisted(() => {
  const selectQueue: unknown[][] = [];
  const insertSpy = vi.fn();
  const preflightMock = vi.fn();
  function chain(result: () => unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result()).then(res, rej);
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  const mockDb: any = {
    select: vi.fn(() => {
      const rows = selectQueue.shift() ?? [];
      return chain(() => rows);
    }),
    insert: vi.fn(() => {
      insertSpy();
      return chain(() => insertedRows);
    }),
    update: vi.fn(() => {
      insertSpy();
      return chain(() => []);
    }),
    delete: vi.fn(() => chain(() => [])),
  };
  let insertedRows: unknown[] = [];
  mockDb.__setInserted = (rows: unknown[]) => {
    insertedRows = rows;
  };
  return { mockDb, selectQueue, insertSpy, preflightMock };
});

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
const { loadViewMock } = vi.hoisted(() => ({ loadViewMock: vi.fn() }));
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

/** Visibility: every SEEN_* id is allowed, everything else is not. */
function seenOnly() {
  preflightMock.mockImplementation(async (entities: Array<{ entity_type: string; entity_id: string }>) =>
    entities.map((e) =>
      e.entity_id.startsWith('10000000')
        ? { allowed: true, reason: 'ok' }
        : { allowed: false, reason: 'not_project_member' },
    ),
  );
  loadViewMock.mockImplementation(async (asker: string) => ({
    asker_user_id: asker,
    is_superuser: false,
    checkMany: preflightMock,
  }));
}

const body = { entity_type: 'bond.contact', id_a: SEEN_1, id_b: SEEN_2, decision: 'duplicate' };

beforeEach(async () => {
  vi.clearAllMocks();
  selectQueue.length = 0;
  mockDb.__setInserted([]);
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
    mockDb.__setInserted([row('bond.contact', SEEN_1, SEEN_2)]);
    const res = await app.inject({ method: 'POST', url: '/v1/dedupe-decisions', payload: body });
    expect(res.statusCode).toBe(403);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'guest'])('a %s cannot list pending pairs', async (role) => {
    as(role);
    selectQueue.push([row('bond.contact', SEEN_1, SEEN_2)]);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(403);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(preflightMock).not.toHaveBeenCalled();
  });

  it('a member can record a decision', async () => {
    as('member');
    selectQueue.push([{ kind: 'human' }], []);
    const written = row('bond.contact', SEEN_1, SEEN_2);
    mockDb.__setInserted([written]);
    const res = await app.inject({ method: 'POST', url: '/v1/dedupe-decisions', payload: body });
    expect(res.statusCode).toBe(201);
    expect(insertSpy).toHaveBeenCalledTimes(1);
  });
});

describe('pending pairs are limited to entities the caller can see', () => {
  const seenPair = () => row('bond.contact', SEEN_1, SEEN_2);
  const halfHiddenPair = () => row('bond.contact', SEEN_3, HIDDEN_1);
  const hiddenTicketPair = () => row('helpdesk.ticket', HIDDEN_1, SEEN_1);
  const uncheckedTypePair = () => row('other.record', OTHER_1, OTHER_2);

  it('a member sees only pairs where both entities are visible to them', async () => {
    as('member');
    const rows = [seenPair(), halfHiddenPair(), hiddenTicketPair(), uncheckedTypePair()];
    selectQueue.push(rows);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending.map((p: { id: string }) => p.id)).toEqual([rows[0]!.id]);
    expect(json.next_cursor).toBeNull();
    // One batch per scan page, as the caller, scoped to the active org; the
    // unchecked type is never sent to the visibility service.
    expect(loadViewMock).toHaveBeenCalledTimes(1);
    expect(loadViewMock).toHaveBeenCalledWith(CALLER, ORG);
    expect(preflightMock).toHaveBeenCalledTimes(1);
    const [entities] = preflightMock.mock.calls[0]!;
    expect(entities.some((e: { entity_type: string }) => e.entity_type === 'other.record')).toBe(false);
    // Each (type, id) once: SEEN_1 appears in two pairs.
    const keys = entities.map((e: { entity_type: string; entity_id: string }) => `${e.entity_type}:${e.entity_id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('a member filtering on an entity type the visibility service cannot check gets nothing', async () => {
    as('member');
    selectQueue.push([uncheckedTypePair()]);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?entity_type=other.record' });
    expect(res.statusCode).toBe(200);
    expect(res.json().pending).toEqual([]);
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('an admin sees pairs of entity types the visibility service cannot check', async () => {
    as('admin');
    const rows = [seenPair(), halfHiddenPair(), uncheckedTypePair()];
    selectQueue.push(rows);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending' });
    expect(res.statusCode).toBe(200);
    // The admin's checked types still go through visibility.
    expect(res.json().pending.map((p: { id: string }) => p.id)).toEqual([rows[0]!.id, rows[2]!.id]);
  });

  it('keeps reading pages until the limit is filled, and resumes after the last row read', async () => {
    as('member');
    // Page 1: a full scan page (50 rows) of pairs the caller cannot see.
    const hiddenPage = Array.from({ length: 50 }, () => halfHiddenPair());
    // Page 2: one visible pair, then more rows.
    const second = [seenPair(), halfHiddenPair(), seenPair()];
    selectQueue.push(hiddenPage, second);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?limit=1' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending.map((p: { id: string }) => p.id)).toEqual([second[0]!.id]);
    expect(mockDb.select).toHaveBeenCalledTimes(2);
    // Stopped inside page 2: the cursor points at the row returned.
    const cursor = JSON.parse(Buffer.from(json.next_cursor, 'base64url').toString('utf8'));
    expect(cursor).toEqual({ id: second[0]!.id, t: second[0]!.decided_at_key });
  });

  it('returns no cursor once the rows run out', async () => {
    as('member');
    selectQueue.push([seenPair(), halfHiddenPair()]);
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?limit=5' });
    expect(res.json().pending).toHaveLength(1);
    expect(res.json().next_cursor).toBeNull();
  });

  it('rejects a cursor it did not issue', async () => {
    as('member');
    const res = await app.inject({ method: 'GET', url: '/v1/dedupe-decisions/pending?cursor=bm90LWEtY3Vyc29y' });
    expect(res.statusCode).toBe(400);
    expect(mockDb.select).not.toHaveBeenCalled();
  });
});
