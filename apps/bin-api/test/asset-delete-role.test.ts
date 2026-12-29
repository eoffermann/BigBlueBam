import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Hard-deleting a Bin asset removes its bytes for good. The asset's creator
// may do it; anyone else's asset needs an org admin or owner (or a
// SuperUser); viewers and guests never can. The rule is checked in the route
// and the service, so it holds when requireCan does not block (a no-op here,
// as in 'warn' mode).

const ORG = '91919191-9191-4191-8191-919191919191';
const CREATOR = '92929292-9292-4292-8292-929292929292';
const OTHER = '93939393-9393-4393-8393-939393939393';
const ASSET = '94949494-9494-4494-8494-949494949494';

const { dbState, driver } = vi.hoisted(() => ({
  dbState: { deleted: 0 },
  driver: { stat: vi.fn(async () => null), delete: vi.fn(async () => undefined) },
}));

vi.mock('../src/env.js', () => ({ env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test' } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/scan.service.js', () => ({
  resolveScanPolicy: vi.fn(async () => ({ allow_unscanned_access: false })),
  setScanOverride: vi.fn(),
}));
vi.mock('../src/lib/storage.js', () => ({
  getMediaDriver: () => driver,
  buildBinObjectKey: vi.fn(),
}));
vi.mock('../src/db/index.js', () => {
  const asset = {
    id: '94949494-9494-4494-8494-949494949494',
    org_id: '91919191-9191-4191-8191-919191919191',
    created_by: '92929292-9292-4292-8292-929292929292',
    object_key: '',
    proxy_object_key: null,
    poster_object_key: null,
  };
  function chain(result: unknown[]): any {
    const obj: any = {};
    obj.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(result).then(res, rej);
    for (const m of ['from', 'where', 'orderBy', 'innerJoin', 'leftJoin']) obj[m] = () => obj;
    obj.limit = async () => result;
    return obj;
  }
  let selects = 0;
  return {
    db: {
      // getAsset first, then the version-key lookup.
      select: () => chain(selects++ % 2 === 0 ? [asset] : []),
      delete: () => {
        dbState.deleted += 1;
        return chain([]);
      },
    },
    connection: { end: vi.fn() },
  };
});

import assetRoutes from '../src/routes/assets.routes.js';

let current = { id: OTHER, role: 'member', is_superuser: false };

describe('Bin asset hard delete', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = { ...current, org_id: ORG, active_org_id: ORG, api_key_scope: null };
    });
    await app.register(assetRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    dbState.deleted = 0;
  });

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} cannot delete an asset, even one they created`, async () => {
      current = { id: CREATOR, role, is_superuser: false };
      const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
      expect(res.statusCode).toBe(403);
      expect(dbState.deleted).toBe(0);
    });
  }

  it("a member cannot delete someone else's asset", async () => {
    current = { id: OTHER, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(403);
    expect(dbState.deleted).toBe(0);
  });

  it("bulk delete reports someone else's asset as not deleted for a member", async () => {
    current = { id: OTHER, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: '/assets/bulk-delete', payload: { ids: [ASSET] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0].deleted).toBe(false);
    expect(dbState.deleted).toBe(0);
  });

  it('the creator can delete their own asset', async () => {
    current = { id: CREATOR, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
    expect(res.statusCode).toBe(200);
    expect(dbState.deleted).toBe(1);
  });

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can delete anyone's asset`, async () => {
      current = { id: OTHER, role, is_superuser: false };
      const res = await app.inject({ method: 'DELETE', url: `/assets/${ASSET}` });
      expect(res.statusCode).toBe(200);
      expect(dbState.deleted).toBe(1);
    });
  }
});
