import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Setting an expiry policy for the organization or a project is org-admin
// work (docs/apps/beacon/help.md, "Set the freshness policy for a team");
// System policy needs a SuperUser. The route checks the org role itself, next
// to requireCan, so the rule holds when requireCan does not block (a no-op
// here, as in 'warn' mode).

const ORG = '71717171-7171-4171-8171-717171717171';

const svc = vi.hoisted(() => ({
  setPolicy: vi.fn(async () => ({ policy: { id: 'p1' }, warnings: [] })),
  resolveExpiryPolicy: vi.fn(async () => ({})),
  // Project scope: the project is in the org, and this caller is not its
  // admin (project admins may set their project's policy).
  assertProjectInOrg: vi.fn(async () => undefined),
  isProjectAdmin: vi.fn(async () => false),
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
vi.mock('../src/services/policy.service.js', () => svc);

import policyRoutes from '../src/routes/policy.routes.js';

let currentRole = 'member';

const orgPolicy = {
  scope: 'Organization',
  min_expiry_days: 7,
  max_expiry_days: 365,
  default_expiry_days: 90,
  grace_period_days: 14,
};

describe('Beacon expiry policy writes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '73737373-7373-4373-8373-737373737373',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(policyRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot rewrite the organization or a project policy`, async () => {
      currentRole = role;
      const org = await app.inject({ method: 'PUT', url: '/policies', payload: orgPolicy });
      expect(org.statusCode).toBe(403);
      const project = await app.inject({
        method: 'PUT',
        url: '/policies',
        payload: { ...orgPolicy, scope: 'Project', project_id: '74747474-7474-4474-8474-747474747474' },
      });
      expect(project.statusCode).toBe(403);
      expect(svc.setPolicy).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can set the organization policy`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'PUT', url: '/policies', payload: orgPolicy });
      expect(res.statusCode).toBe(200);
      expect(svc.setPolicy).toHaveBeenCalledTimes(1);
    });
  }

  it('an org admin still cannot set the System policy', async () => {
    currentRole = 'admin';
    const res = await app.inject({ method: 'PUT', url: '/policies', payload: { ...orgPolicy, scope: 'System' } });
    expect(res.statusCode).toBe(403);
    expect(svc.setPolicy).not.toHaveBeenCalled();
  });

  it('any member can still read the effective policy', async () => {
    currentRole = 'viewer';
    const res = await app.inject({ method: 'GET', url: '/policies' });
    expect(res.statusCode).toBe(200);
  });
});
