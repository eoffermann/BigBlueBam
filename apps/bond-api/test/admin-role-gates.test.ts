import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Administering pipelines and stages is org-admin work (docs/apps/bond/help.md).
// The routes check the org role themselves, next to requireCan, so the rule
// holds when requireCan does not block (a no-op here, as in 'warn' mode) and
// for browser sessions, which carry no API-key scope.

const ORG = '31313131-3131-4131-8131-313131313131';
const PIPELINE = '32323232-3232-4232-8232-323232323232';

const svc = vi.hoisted(() => ({
  createPipeline: vi.fn(async () => ({ id: 'p1' })),
  deletePipeline: vi.fn(async () => ({ deleted: true })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/pipeline.service.js', () => svc);

import pipelineRoutes from '../src/routes/pipelines.routes.js';

let currentRole = 'member';

describe('Bond pipeline administration checks the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '33333333-3333-4333-8333-333333333333',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(pipelineRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot create or delete a pipeline`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/pipelines', payload: { name: 'Sales' } });
      expect(create.statusCode).toBe(403);
      const del = await app.inject({ method: 'DELETE', url: `/pipelines/${PIPELINE}` });
      expect(del.statusCode).toBe(403);
      expect(svc.createPipeline).not.toHaveBeenCalled();
      expect(svc.deletePipeline).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can create a pipeline`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'POST', url: '/pipelines', payload: { name: 'Sales' } });
      expect(res.statusCode).toBe(201);
      expect(svc.createPipeline).toHaveBeenCalledTimes(1);
    });
  }
});
