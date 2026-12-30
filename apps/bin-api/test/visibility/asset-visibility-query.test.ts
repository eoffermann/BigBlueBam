import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Bin stores visibility 'private' / 'project' at create. listAssets and
// getAsset apply it: a private asset created by user A is not visible to a
// plain member B of the same org.
//
// The DB mock returns the private row unless the query constrains
// bin_assets.visibility or bin_assets.created_by, so a fix that adds the
// visibility predicate to the SQL (or a JS check after the read) passes.

const { ORG, PRIVATE_ROW } = vi.hoisted(() => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  return {
    ORG,
    PRIVATE_ROW: {
      id: '22222222-2222-4222-8222-222222222222',
      org_id: ORG,
      project_id: null,
      folder_id: null,
      name: 'salary-review.xlsx',
      content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      object_key: `${ORG}/bin/22222222-2222-4222-8222-222222222222/v-salary-review.xlsx`,
      size: 10,
      scan_status: 'clean',
      visibility: 'private',
      tags: [],
      created_by: 'user-a',
      archived_at: null,
    },
  };
});

vi.mock('../../src/env.js', () => ({
  env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test', DATABASE_URL: 'postgres://x:x@localhost/x' },
}));
vi.mock('../../src/lib/storage.js', () => ({
  getMediaDriver: vi.fn(),
  buildBinObjectKey: vi.fn(),
}));
vi.mock('../../src/services/scan.service.js', () => ({
  resolveScanPolicy: vi.fn(async () => ({ allow_unscanned_access: false })),
  setScanOverride: vi.fn(),
}));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../../src/db/schema/index.js', () => {
  const table = (name: string) =>
    new Proxy({ __table: name } as Record<string, unknown>, {
      get: (t, k) => (k in t ? t[k as string] : { __col: `${name}.${String(k)}` }),
    });
  return {
    binAssets: table('bin_assets'),
    binAssetVersions: table('bin_asset_versions'),
    binFolders: table('bin_folders'),
  };
});
vi.mock('../../src/db/index.js', () => {
  function safeString(v: unknown): string {
    const seen = new WeakSet();
    return JSON.stringify(v, (_k, val) => {
      if (val && typeof val === 'object') {
        if (seen.has(val)) return undefined;
        seen.add(val);
      }
      return val;
    });
  }
  const select = () => {
    let whereText = '';
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.where = (w: unknown) => {
      whereText = safeString(w) ?? '';
      return c;
    };
    c.orderBy = () => c;
    c.limit = () => c;
    c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      const constrained =
        whereText.includes('bin_assets.visibility') || whereText.includes('bin_assets.created_by');
      return Promise.resolve(constrained ? [] : [PRIVATE_ROW]).then(ok, bad);
    };
    return c;
  };
  const db = { select, insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn(async () => []) };
  return { db, readDb: db };
});

import assetRoutes from '../../src/routes/assets.routes.js';

describe('Bin private visibility applies in the asset queries', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      // Plain member B of the same org; not the creator, not an admin.
      (req as unknown as { user: unknown }).user = {
        id: 'user-b',
        org_id: ORG,
        active_org_id: ORG,
        role: 'member',
        is_superuser: false,
      };
    });
    await app.register(assetRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it("GET /assets/:id hides another member's private asset", async () => {
    const res = await app.inject({ method: 'GET', url: `/assets/${PRIVATE_ROW.id}` });
    expect([403, 404]).toContain(res.statusCode);
  });

  it("GET /assets does not list another member's private asset", async () => {
    const res = await app.inject({ method: 'GET', url: '/assets' });
    const ids = ((res.json() as { data?: Array<{ id: string }> }).data ?? []).map((a) => a.id);
    expect(ids).not.toContain(PRIVATE_ROW.id);
  });
});
