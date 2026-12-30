import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// PATCH and DELETE /v1/collaborators/:collabId change who can see or edit a
// document, so they require edit rights on the collaborator's document (SuperUser,
// org admin/owner, the creator, or an 'edit' collaborator). A collaborator may
// also remove their own grant. A 'view' collaborator cannot raise their own
// grant, and a member with no grant cannot remove someone else's.

const rowsByTable = new Map<unknown, unknown[]>();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();

function chain(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'set', 'values', 'groupBy']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  obj.limit = vi.fn().mockReturnValue(obj);
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => ({
      from: (table: unknown) => chain(rowsByTable.get(table) ?? []),
    })),
    insert: vi.fn(() => chain([])),
    update: (...a: unknown[]) => {
      mockUpdate(...a);
      return chain([{ id: 'c1', permission: 'edit' }]);
    },
    delete: (...a: unknown[]) => {
      mockDelete(...a);
      return chain([{ id: 'c1' }]);
    },
    transaction: vi.fn(),
    execute: vi.fn(),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4005,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    S3_ENDPOINT: 'http://minio:9000',
    S3_ACCESS_KEY: 'minioadmin',
    S3_SECRET_KEY: 'minioadmin',
    S3_BUCKET: 'brief-uploads',
    S3_REGION: 'us-east-1',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BEACON_API_INTERNAL_URL: 'http://beacon-api:4004',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));

const ORG = '00000000-0000-0000-0000-000000000001';
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const VIEW_COLLAB_USER = '00000000-0000-0000-0000-0000000000b1';
const OTHER_MEMBER = '00000000-0000-0000-0000-0000000000c1';
const ADMIN = '00000000-0000-0000-0000-0000000000f1';
const DOC = '00000000-0000-0000-0000-0000000000d1';
const COLLAB = '00000000-0000-0000-0000-0000000000e1';

async function buildApp(userId: string, role = 'member') {
  const schema = await import('../src/db/schema/index.js');
  rowsByTable.clear();
  rowsByTable.set(schema.briefCollaborators, [
    { id: COLLAB, document_id: DOC, user_id: VIEW_COLLAB_USER, permission: 'view' },
  ]);
  rowsByTable.set(schema.briefDocuments, [
    {
      id: DOC,
      org_id: ORG,
      created_by: OWNER,
      visibility: 'private',
      project_id: null,
      status: 'draft',
    },
  ]);

  const app = Fastify();
  // The collaborator list route is gated by requireCan; a no-op here (as in
  // 'warn' mode), since these cases test the document-level edit check.
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as any).user = {
      id: userId,
      org_id: ORG,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.status(status).send({ error: { code: (err as { code?: string }).code, message: err.message } });
  });
  const { default: collaboratorRoutes } = await import('../src/routes/collaborator.routes.js');
  await app.register(collaboratorRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

describe('Brief collaborator PATCH/DELETE require edit rights on the document', () => {
  beforeEach(() => {
    vi.resetModules();
    mockUpdate.mockClear();
    mockDelete.mockClear();
  });

  it('a view collaborator cannot raise their own grant to edit (member role)', async () => {
    const app = await buildApp(VIEW_COLLAB_USER);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/collaborators/${COLLAB}`,
      payload: { permission: 'edit' },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('a view collaborator cannot raise their own grant to edit (viewer role)', async () => {
    const app = await buildApp(VIEW_COLLAB_USER, 'viewer');
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/collaborators/${COLLAB}`,
      payload: { permission: 'edit' },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('a member with no grant cannot remove another user grant on a private doc', async () => {
    const app = await buildApp(OTHER_MEMBER);
    const res = await app.inject({ method: 'DELETE', url: `/v1/collaborators/${COLLAB}` });
    expect(mockDelete).not.toHaveBeenCalled();
    expect([403, 404]).toContain(res.statusCode);
    await app.close();
  });

  it('a member with no grant cannot change another user grant', async () => {
    const app = await buildApp(OTHER_MEMBER);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/collaborators/${COLLAB}`,
      payload: { permission: 'view' },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect([403, 404]).toContain(res.statusCode);
    await app.close();
  });

  it('the document creator can change a collaborator grant', async () => {
    const app = await buildApp(OWNER);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/collaborators/${COLLAB}`,
      payload: { permission: 'edit' },
    });
    expect(res.statusCode).toBe(200);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('an org admin can remove a collaborator grant', async () => {
    const app = await buildApp(ADMIN, 'admin');
    const res = await app.inject({ method: 'DELETE', url: `/v1/collaborators/${COLLAB}` });
    expect(res.statusCode).toBe(200);
    expect(mockDelete).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('a view collaborator can remove their own grant', async () => {
    const app = await buildApp(VIEW_COLLAB_USER);
    const res = await app.inject({ method: 'DELETE', url: `/v1/collaborators/${COLLAB}` });
    expect(res.statusCode).toBe(200);
    expect(mockDelete).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('a malformed collaborator id is a 400 without any write', async () => {
    const app = await buildApp(OWNER);
    const bad = await app.inject({
      method: 'PATCH',
      url: '/v1/collaborators/not-a-uuid',
      payload: { permission: 'edit' },
    });
    expect(bad.statusCode).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
    await app.close();
  });
});
