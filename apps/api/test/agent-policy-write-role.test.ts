import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /v1/agent-policies/:agent_user_id sets an agent's kill switch and tool
// allowlist. Only org admins and owners may write a policy, checked in the
// route whatever BBB_PERMISSIONS_ENFORCE is set to, and nobody may change the
// policy that governs their own account (so a disabled agent cannot turn
// itself back on with its own key).

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    PORT: 4000,
    HOST: '0.0.0.0',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    UPLOAD_MAX_FILE_SIZE: 10485760,
    UPLOAD_ALLOWED_TYPES: 'image/*',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/db/index.js', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn() },
  connection: { end: vi.fn() },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  // Browser sessions carry no API-key scope, so requireScope lets them through.
  requireScope: () => async (request: any) => {
    if (request.user?.api_key_scope === null) return;
  },
}));

const AGENT = '99999999-9999-4999-8999-999999999999';
const CALLER = '88888888-8888-4888-8888-888888888888';
const ORG_A = '11111111-1111-4111-8111-111111111111';

const setPolicy = vi.fn(async () => ({
  agent_user_id: AGENT,
  org_id: ORG_A,
  enabled: true,
  allowed_tools: ['*'],
  channel_subscriptions: [],
  rate_limit_override: null,
  notes: null,
  updated_at: new Date(),
  updated_by: CALLER,
  updated_by_user: null,
  confirmation_required: false,
}));

vi.mock('../src/services/agent-policy.service.js', () => ({
  setPolicy,
  getPolicy: vi.fn(),
  listPolicies: vi.fn(async () => []),
  checkPolicy: vi.fn(),
}));

async function buildApp(role: string, callerId = CALLER, kind = 'human'): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('redis', { publish: vi.fn() } as any);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    (request as any).user = {
      id: callerId,
      org_id: ORG_A,
      active_org_id: ORG_A,
      role,
      is_superuser: false,
      kind,
      api_key_scope: null,
    };
  });
  const { default: routes } = await import('../src/routes/agent-policies.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

describe('agent policy writes require an org admin or owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  for (const role of ['member', 'viewer', 'guest']) {
    it(`an org ${role} cannot re-enable a disabled agent`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/agent-policies/${AGENT}`,
        payload: { enabled: true, allowed_tools: ['*'] },
      });
      expect(setPolicy).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      await app.close();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can set an agent's policy`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/agent-policies/${AGENT}`,
        payload: { enabled: false },
      });
      expect(res.statusCode).toBe(200);
      expect(setPolicy).toHaveBeenCalledTimes(1);
      await app.close();
    });
  }

  it('an agent cannot change its own policy, even with an admin role', async () => {
    const app = await buildApp('admin', AGENT, 'agent');
    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-policies/${AGENT}`,
      payload: { enabled: true, allowed_tools: ['*'] },
    });
    expect(res.statusCode).toBe(403);
    expect(setPolicy).not.toHaveBeenCalled();
    await app.close();
  });

  it('an agent cannot change its own policy by writing its id in upper case', async () => {
    const self = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
    const app = await buildApp('admin', self, 'agent');
    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-policies/${self.toUpperCase()}`,
      payload: { enabled: true, allowed_tools: ['*'] },
    });
    expect(res.statusCode).toBe(403);
    expect(setPolicy).not.toHaveBeenCalled();
    await app.close();
  });
});
