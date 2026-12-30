import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';

// Allowed and refused paths for the Bin visibility rule (Bin master §9.4):
// the creator keeps full use of a private file, every member keeps using
// organization files, another member cannot read or delete a private file,
// and 'project' visibility needs a project.

const ORG = '00000000-0000-0000-0000-000000000001';
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '00000000-0000-0000-0000-0000000000b1';
const ASSET = '00000000-0000-0000-0000-0000000000f1';

const { state, driver } = vi.hoisted(() => ({
  state: {
    row: null as Record<string, unknown> | null,
    caller: { id: '', org_id: '', role: 'member' },
  },
  driver: {
    stat: vi.fn(async () => ({ size: 1 })),
    delete: vi.fn(async () => undefined),
  },
}));

function chain(result: () => unknown[]) {
  const obj: Record<string, unknown> = {};
  obj.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
    Promise.resolve(result()).then(ok, bad);
  for (const k of ['from', 'where', 'orderBy', 'innerJoin', 'leftJoin', 'limit', 'returning']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  return obj;
}

vi.mock('../../src/db/index.js', () => ({
  db: {
    // Asset reads return the configured row; version reads find none.
    select: vi.fn((shape?: Record<string, unknown>) =>
      chain(() => (shape && 'object_key' in shape ? [] : state.row ? [state.row] : [])),
    ),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(() => chain(() => [])),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../../src/env.js', () => ({
  env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test' },
}));
vi.mock('../../src/lib/storage.js', () => ({
  getMediaDriver: vi.fn(() => driver),
  buildBinObjectKey: vi.fn(),
}));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../../src/services/scan.service.js', () => ({
  resolveScanPolicy: vi.fn(async () => ({ allow_unscanned_access: false })),
  setScanOverride: vi.fn(),
}));

import assetRoutes from '../../src/routes/assets.routes.js';
import { assetVisibleTo } from '../../src/services/asset.service.js';

function asset(visibility: string, projectId: string | null = null) {
  return {
    id: ASSET,
    org_id: ORG,
    project_id: projectId,
    folder_id: null,
    name: 'roadmap.pdf',
    content_type: 'application/pdf',
    object_key: `${ORG}/bin/${ASSET}/v1-roadmap.pdf`,
    proxy_object_key: null,
    poster_object_key: null,
    size: 10,
    scan_status: 'clean',
    visibility,
    tags: [],
    created_by: OWNER,
    archived_at: null,
  };
}

describe('Bin asset visibility: allowed and refused paths', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { ...state.caller, is_superuser: false };
    });
    await app.register(assetRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    driver.delete.mockClear();
  });

  it('the creator reads their own private asset', async () => {
    state.row = asset('private');
    state.caller = { id: OWNER, org_id: ORG, role: 'member' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(ASSET);
  });

  it('any member reads an organization asset', async () => {
    state.row = asset('organization');
    state.caller = { id: OTHER, org_id: ORG, role: 'member' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(200);
  });

  it('an org admin reads a project asset', async () => {
    state.row = asset('project', '00000000-0000-0000-0000-0000000000c1');
    state.caller = { id: OTHER, org_id: ORG, role: 'admin' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(200);
  });

  it('an org admin does not read another person\'s private asset', async () => {
    state.row = asset('private');
    state.caller = { id: OTHER, org_id: ORG, role: 'admin' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(404);
  });

  it('an asset of another org is not found', async () => {
    state.row = asset('organization');
    state.caller = { id: OTHER, org_id: '00000000-0000-0000-0000-000000000002', role: 'owner' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(404);
  });

  it("another member cannot delete a private asset, and its bytes stay", async () => {
    state.row = asset('private');
    state.caller = { id: OTHER, org_id: ORG, role: 'member' };
    const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(404);
    expect(driver.delete).not.toHaveBeenCalled();
  });

  it('the creator deletes their own private asset', async () => {
    state.row = asset('private');
    state.caller = { id: OWNER, org_id: ORG, role: 'member' };
    const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(200);
    expect(driver.delete).toHaveBeenCalled();
  });

  it("bulk delete reports another member's private asset as not deleted", async () => {
    state.row = asset('private');
    state.caller = { id: OTHER, org_id: ORG, role: 'member' };
    const res = await app.inject({
      method: 'POST',
      url: '/assets/bulk-delete',
      payload: { ids: [ASSET] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0].deleted).toBe(false);
    expect(driver.delete).not.toHaveBeenCalled();
  });

  it("another member cannot download a private asset", async () => {
    state.row = asset('private');
    state.caller = { id: OTHER, org_id: ORG, role: 'member' };
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}/raw` });
    expect(res.statusCode).toBe(404);
  });

  it("'project' visibility without a project is refused at create", async () => {
    state.caller = { id: OWNER, org_id: ORG, role: 'member' };
    const res = await app.inject({
      method: 'POST',
      url: '/assets',
      payload: { name: 'a.csv', content_type: 'text/csv', visibility: 'project' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a project asset must name a project in the caller org', async () => {
    state.caller = { id: OWNER, org_id: ORG, role: 'member' };
    const res = await app.inject({
      method: 'POST',
      url: '/assets',
      payload: {
        name: 'a.csv',
        content_type: 'text/csv',
        visibility: 'project',
        project_id: '00000000-0000-0000-0000-0000000000c9',
      },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('assetVisibleTo SQL', () => {
  const dialect = new PgDialect();

  it('a member is limited to own private files and project files of their projects', () => {
    const q = dialect.sqlToQuery(assetVisibleTo({ id: OTHER, org_id: ORG, role: 'member' }));
    expect(q.sql).toContain('project_memberships');
    expect(q.sql).toContain("<> 'private'");
    expect(q.params).toContain(OTHER);
  });

  it('an admin sees every non-private file but still only their own private ones', () => {
    const q = dialect.sqlToQuery(assetVisibleTo({ id: OTHER, org_id: ORG, role: 'admin' }));
    expect(q.sql).not.toContain('project_memberships');
    expect(q.sql).toContain("= 'private'");
    expect(q.params).toContain(OTHER);
  });
});
