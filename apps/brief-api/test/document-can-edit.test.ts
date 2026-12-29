import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// GET /v1/documents/:id tells the caller whether they may edit the document
// (can_edit), using the same rule as the edit guard and the Yjs socket, so
// the editor can open read-only instead of accepting typing the server drops.
// Visibility grants viewing only.

const rowsByTable = new Map<unknown, unknown[]>();

function chain(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'set', 'values', 'groupBy', 'limit']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => ({ from: (table: unknown) => chain(rowsByTable.get(table) ?? []) })),
    insert: vi.fn(() => chain([])),
    update: vi.fn(() => chain([])),
    delete: vi.fn(() => chain([])),
    transaction: vi.fn(),
    execute: vi.fn(),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'info',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BEACON_API_INTERNAL_URL: 'http://beacon-api:4004',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/services/document.service.js', () => ({}));
vi.mock('../src/services/yjs-persistence.service.js', () => ({}));
vi.mock('../src/services/embedding.service.js', () => ({ invalidateDocumentEmbedding: vi.fn() }));

const ORG = '00000000-0000-0000-0000-000000000001';
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const MEMBER = '00000000-0000-0000-0000-0000000000b1';
const DOC = '00000000-0000-0000-0000-0000000000d1';

async function get(userId: string, role: string, collaborators: unknown[]) {
  const schema = await import('../src/db/schema/index.js');
  rowsByTable.clear();
  rowsByTable.set(schema.briefDocuments, [
    { id: DOC, org_id: ORG, created_by: OWNER, visibility: 'organization', project_id: null, slug: 'doc', yjs_state: 'x' },
  ]);
  rowsByTable.set(schema.briefCollaborators, collaborators);
  const app = Fastify();
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as any).user = { id: userId, org_id: ORG, role, is_superuser: false, api_key_scope: null };
  });
  const { default: documentRoutes } = await import('../src/routes/document.routes.js');
  await app.register(documentRoutes, { prefix: '/v1' });
  await app.ready();
  const res = await app.inject({ method: 'GET', url: `/v1/documents/${DOC}` });
  await app.close();
  return res;
}

describe('GET /v1/documents/:id reports can_edit', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('a member reading an organization document without a grant gets can_edit false', async () => {
    const res = await get(MEMBER, 'member', []);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.can_edit).toBe(false);
    expect(res.json().data.yjs_state).toBeUndefined();
  });

  it('a view collaborator gets can_edit false', async () => {
    const res = await get(MEMBER, 'member', [{ permission: 'view' }]);
    expect(res.json().data.can_edit).toBe(false);
  });

  // Allowed paths.
  it('an edit collaborator gets can_edit true', async () => {
    const res = await get(MEMBER, 'member', [{ permission: 'edit' }]);
    expect(res.json().data.can_edit).toBe(true);
  });

  it('the creator and an org admin get can_edit true', async () => {
    expect((await get(OWNER, 'member', [])).json().data.can_edit).toBe(true);
    expect((await get(MEMBER, 'admin', [])).json().data.can_edit).toBe(true);
  });
});
