import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// GET /executions lists runs across the org. Viewers and guests have no run
// history (403). The route passes the caller to the service as the viewer,
// and the service narrows members to the automations they own or that run
// as them (automationRunsVisibleTo) while org admins and owners see every
// run. The route decides this from the org role itself, so it holds when
// requireCan does not block (a no-op here, as in 'warn' mode).

const ORG = '81818181-8181-4181-8181-818181818181';
const CALLER = '82828282-8282-4282-8282-828282828282';

const svc = vi.hoisted(() => ({
  listOrgExecutions: vi.fn(async () => ({ data: [], meta: { next_cursor: null, has_more: false } })),
  listExecutions: vi.fn(),
  getExecution: vi.fn(),
  retryExecution: vi.fn(),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
}));
vi.mock('../src/middleware/authorize.js', () => ({ requireAutomationAccess: () => async () => {} }));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/execution.service.js', () => svc);

import executionRoutes from '../src/routes/execution.routes.js';

let currentRole = 'member';
let currentSuperuser = false;

describe('GET /executions is scoped by the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: currentSuperuser,
        api_key_scope: null,
      };
    });
    await app.register(executionRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    currentSuperuser = false;
  });

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} has no run history`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'GET', url: '/executions' });
      expect(res.statusCode).toBe(403);
      expect(svc.listOrgExecutions).not.toHaveBeenCalled();
    });
  }

  for (const role of ['member', 'admin', 'owner']) {
    it(`an org ${role} lists runs as themselves`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'GET', url: '/executions' });
      expect(res.statusCode).toBe(200);
      expect(svc.listOrgExecutions).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: ORG,
          viewer: { id: CALLER, role, is_superuser: false },
        }),
      );
    });
  }

  it('a SuperUser lists runs as a SuperUser', async () => {
    currentRole = 'member';
    currentSuperuser = true;
    await app.inject({ method: 'GET', url: '/executions' });
    expect(svc.listOrgExecutions).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { id: CALLER, role: 'member', is_superuser: true } }),
    );
  });
});
