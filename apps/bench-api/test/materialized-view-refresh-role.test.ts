import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// A manual REFRESH MATERIALIZED VIEW is expensive and the worker refreshes
// the views on its own schedule, so the manual refresh is org-admin work.
// The route checks the org role itself, next to requireCan, so the rule
// holds when requireCan does not block (a no-op here, as in 'warn' mode).

const svc = vi.hoisted(() => ({
  listMaterializedViews: vi.fn(async () => []),
  refreshView: vi.fn(async (name: string) => ({ view_name: name, refreshed_at: 'now', row_count: 0 })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/materialized-view.service.js', () => svc);

import materializedViewsRoutes from '../src/routes/materialized-views.routes.js';

let currentRole = 'member';

describe('Bench materialized-view refresh checks the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '51515151-5151-4151-8151-515151515151',
        org_id: '52525252-5252-4252-8252-525252525252',
        active_org_id: '52525252-5252-4252-8252-525252525252',
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(materializedViewsRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['guest', 'viewer', 'member']) {
    it(`an org ${role} cannot refresh a materialized view`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'POST', url: '/materialized-views/bench_mv_pipeline_snapshot/refresh' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details[0].required_role).toBe('admin');
      expect(svc.refreshView).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} refreshes a materialized view`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'POST', url: '/materialized-views/bench_mv_pipeline_snapshot/refresh' });
      expect(res.statusCode).toBe(200);
      expect(svc.refreshView).toHaveBeenCalledWith('bench_mv_pipeline_snapshot');
    });
  }
});
