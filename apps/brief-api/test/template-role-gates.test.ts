import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Org templates are created and maintained by administrators
// (docs/apps/brief/help.md). The routes check the org role themselves, next
// to requireCan, so the rule holds when requireCan does not block (a no-op
// here, as in 'warn' mode).

const ORG = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';
const TEMPLATE = 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2';

const svc = vi.hoisted(() => ({
  createTemplate: vi.fn(async () => ({ id: 't1' })),
  deleteTemplate: vi.fn(async () => ({ id: 't1' })),
  listTemplates: vi.fn(async () => []),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/template.service.js', () => svc);

import templateRoutes from '../src/routes/template.routes.js';

let currentRole = 'member';

describe('Brief template writes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(templateRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot create or delete an org template`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/templates', payload: { name: 'Spec' } });
      expect(create.statusCode).toBe(403);
      const del = await app.inject({ method: 'DELETE', url: `/templates/${TEMPLATE}` });
      expect(del.statusCode).toBe(403);
      expect(svc.createTemplate).not.toHaveBeenCalled();
      expect(svc.deleteTemplate).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can delete an org template`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'DELETE', url: `/templates/${TEMPLATE}` });
      expect(res.statusCode).toBe(200);
      expect(svc.deleteTemplate).toHaveBeenCalledTimes(1);
    });
  }
});
