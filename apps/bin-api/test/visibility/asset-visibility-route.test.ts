import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// bin_assets.visibility ('private' | 'project' | 'organization') decides who
// sees an asset. A private asset is visible only to its creator (the rule the
// platform visibility preflight documents for bin assets), even when the
// database read returns the row: the row is re-checked after the read.

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '00000000-0000-0000-0000-0000000000b1';
const ORG = '00000000-0000-0000-0000-000000000001';
const ASSET = '00000000-0000-0000-0000-0000000000f1';

const privateAsset = {
  id: ASSET,
  org_id: ORG,
  project_id: null,
  folder_id: null,
  name: 'hr-salaries-2027.xlsx',
  content_type: 'application/octet-stream',
  object_key: 'k',
  size: 10,
  scan_status: 'clean',
  visibility: 'private',
  tags: [],
  created_by: OWNER,
  archived_at: null,
  created_at: new Date('2026-12-01'),
};

function chain(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const k of ['from', 'where', 'orderBy', 'innerJoin', 'leftJoin', 'limit']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  return obj;
}

vi.mock('../../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => chain([privateAsset])),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../../src/env.js', () => ({
  env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test' },
}));
vi.mock('../../src/lib/storage.js', () => ({
  getMediaDriver: vi.fn(),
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

describe('Bin honors asset visibility on read routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: OTHER,
        org_id: ORG,
        role: 'member',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(assetRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it("GET /assets/:id does not return another user's private asset", async () => {
    const res = await app.inject({ method: 'GET', url: `/assets/${ASSET}` });
    expect(res.body).not.toContain('hr-salaries-2027');
    expect(res.statusCode).toBe(404);
  });

  it("GET /assets does not list another user's private asset", async () => {
    const res = await app.inject({ method: 'GET', url: '/assets' });
    expect(res.body).not.toContain('hr-salaries-2027');
  });
});
