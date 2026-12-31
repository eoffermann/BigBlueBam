import { describe, it, expect, vi, beforeEach } from 'vitest';

// Acting on a Brief comment by its id (react, remove a reaction, resolve,
// edit, delete) needs view access to the comment's document under the
// Brief document access rule (lib/document-access.ts), the same rule that
// guards GET /documents/:id and its comment list. Being in the document's
// org is not enough: a comment on a private document, or on a project
// document outside the caller's projects, is reported as not found and
// nothing is written.

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: h.mockUpdate,
    delete: h.mockDelete,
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
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

const ORG = '71717171-7171-4717-8717-717171717171';
const OTHER_ORG = '71717171-7171-4717-8717-7171717171ff';
const AUTHOR = '72727272-7272-4727-8727-727272727272';
const READER = '73737373-7373-4737-8737-737373737373';
const DOC = '74747474-7474-4747-8747-747474747474';
const PROJECT = '75757575-7575-4757-8757-757575757575';
const COMMENT = '76767676-7676-4767-8767-767676767676';

const READER_MEMBER = { id: READER, org_id: ORG, role: 'member', is_superuser: false };
const READER_VIEWER = { id: READER, org_id: ORG, role: 'viewer', is_superuser: false };

let doc: { visibility: string; project_id: string | null; org_id: string };
let collaborator: { permission: string } | null;
let projectMember: boolean;

function rows(fields: Record<string, unknown> | undefined): unknown[] {
  const keys = Object.keys(fields ?? {});
  if (keys.length === 0) {
    // The comment itself, written by the reader.
    return [
      {
        id: COMMENT,
        document_id: DOC,
        parent_id: null,
        author_id: READER,
        body: 'Looks good',
        resolved: false,
        resolved_by: null,
      },
    ];
  }
  if (keys.includes('visibility') || keys.includes('org_id')) {
    return [{ id: DOC, org_id: doc.org_id, project_id: doc.project_id, visibility: doc.visibility, created_by: AUTHOR }];
  }
  if (keys.includes('permission')) return collaborator ? [collaborator] : [];
  // project membership lookup ({ id })
  return projectMember ? [{ id: 'pm' }] : [];
}

function chain(result: unknown[]) {
  const obj: Record<string, unknown> = {};
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
  for (const m of ['from', 'where', 'orderBy', 'innerJoin', 'leftJoin', 'set', 'values', 'onConflictDoNothing']) {
    obj[m] = vi.fn(() => obj);
  }
  obj.limit = vi.fn(() => Promise.resolve(result));
  obj.returning = vi.fn(() => Promise.resolve(result));
  return obj;
}

async function statusOf(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1;
  }
}

async function service() {
  return import('../src/services/comment.service.js');
}

describe('comment actions follow the document access rule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    doc = { visibility: 'private', project_id: null, org_id: ORG };
    collaborator = null;
    projectMember = false;
    h.mockSelect.mockImplementation((fields?: Record<string, unknown>) => chain(rows(fields)));
    const written = [{ id: 'r1', comment_id: COMMENT, user_id: READER, emoji: '+1', resolved: true }];
    h.mockInsert.mockImplementation(() => chain(written));
    h.mockUpdate.mockImplementation(() => chain(written));
    h.mockDelete.mockImplementation(() => chain(written));
  });

  it('refuses a reaction on a comment in a private document the caller cannot view', async () => {
    const svc = await service();
    expect(await statusOf(svc.addReaction(COMMENT, READER_MEMBER, '+1'))).toBe(404);
    expect(await statusOf(svc.addReaction(COMMENT, READER_VIEWER, '+1'))).toBe(404);
    expect(await statusOf(svc.removeReaction(COMMENT, READER_MEMBER, '+1'))).toBe(404);
    expect(h.mockInsert).not.toHaveBeenCalled();
    expect(h.mockDelete).not.toHaveBeenCalled();
  });

  it('refuses resolve, edit and delete on a comment in a document the caller cannot view', async () => {
    const svc = await service();
    expect(await statusOf(svc.toggleResolve(COMMENT, READER_MEMBER))).toBe(404);
    expect(await statusOf(svc.updateComment(COMMENT, 'edited', READER_MEMBER))).toBe(404);
    expect(await statusOf(svc.deleteComment(COMMENT, READER_MEMBER, false))).toBe(404);
    expect(h.mockUpdate).not.toHaveBeenCalled();
    expect(h.mockDelete).not.toHaveBeenCalled();
  });

  it('refuses a project document to a caller outside the project', async () => {
    doc = { visibility: 'project', project_id: PROJECT, org_id: ORG };
    const svc = await service();
    expect(await statusOf(svc.addReaction(COMMENT, READER_MEMBER, '+1'))).toBe(404);
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('refuses a comment whose document is in another org', async () => {
    doc = { visibility: 'organization', project_id: null, org_id: OTHER_ORG };
    const svc = await service();
    expect(await statusOf(svc.addReaction(COMMENT, READER_MEMBER, '+1'))).toBe(404);
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('allows a reaction when the caller can view the document', async () => {
    const cases: Array<() => void> = [
      () => {
        doc = { visibility: 'organization', project_id: null, org_id: ORG };
      },
      () => {
        doc = { visibility: 'project', project_id: PROJECT, org_id: ORG };
        projectMember = true;
      },
      () => {
        collaborator = { permission: 'view' };
      },
    ];
    for (const setUp of cases) {
      doc = { visibility: 'private', project_id: null, org_id: ORG };
      collaborator = null;
      projectMember = false;
      setUp();
      const svc = await service();
      expect(await statusOf(svc.addReaction(COMMENT, READER_VIEWER, '+1'))).toBe('ok');
    }
    expect(h.mockInsert).toHaveBeenCalledTimes(3);
  });

  it('allows resolve and the author edit on a document the caller can view', async () => {
    doc = { visibility: 'organization', project_id: null, org_id: ORG };
    const svc = await service();
    expect(await statusOf(svc.toggleResolve(COMMENT, READER_MEMBER))).toBe('ok');
    expect(await statusOf(svc.updateComment(COMMENT, 'edited', READER_MEMBER))).toBe('ok');
  });
});

describe('comment routes by id answer as the document access rule says', () => {
  async function appFor(user: typeof READER_MEMBER) {
    const Fastify = (await import('fastify')).default;
    const { default: commentRoutes } = await import('../src/routes/comment.routes.js');
    const app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = { ...user, active_org_id: user.org_id };
    });
    await app.register(commentRoutes);
    await app.ready();
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    doc = { visibility: 'private', project_id: null, org_id: ORG };
    collaborator = null;
    projectMember = false;
    h.mockSelect.mockImplementation((fields?: Record<string, unknown>) => chain(rows(fields)));
    const written = [{ id: 'r1', comment_id: COMMENT, user_id: READER, emoji: '+1', resolved: true }];
    h.mockInsert.mockImplementation(() => chain(written));
    h.mockUpdate.mockImplementation(() => chain(written));
    h.mockDelete.mockImplementation(() => chain(written));
  });

  it('refuses a same-org member on a private document they cannot view', async () => {
    const app = await appFor(READER_MEMBER);
    const add = await app.inject({ method: 'POST', url: `/comments/${COMMENT}/reactions`, payload: { emoji: '+1' } });
    const remove = await app.inject({ method: 'DELETE', url: `/comments/${COMMENT}/reactions/%2B1` });
    const resolve = await app.inject({ method: 'POST', url: `/comments/${COMMENT}/resolve` });
    expect([add.statusCode, remove.statusCode, resolve.statusCode]).toEqual([404, 404, 404]);
    expect(h.mockInsert).not.toHaveBeenCalled();
    expect(h.mockDelete).not.toHaveBeenCalled();
    expect(h.mockUpdate).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts a reaction from a member who can view the document', async () => {
    doc = { visibility: 'organization', project_id: null, org_id: ORG };
    const app = await appFor(READER_MEMBER);
    const add = await app.inject({ method: 'POST', url: `/comments/${COMMENT}/reactions`, payload: { emoji: '+1' } });
    expect(add.statusCode).toBe(201);
    expect(h.mockInsert).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
