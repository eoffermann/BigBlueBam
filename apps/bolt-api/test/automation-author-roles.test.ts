import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Creating an automation subscribes it to org events, so only members,
// admins, owners and SuperUsers may create one. Viewers and guests are
// refused at the route on every path that makes a new automation (create,
// duplicate, instantiate a template), whatever the permissions resolver says.

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4006,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    MCP_INTERNAL_URL: 'http://mcp-server:3001',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

const { createAutomation, duplicateAutomation } = vi.hoisted(() => ({
  createAutomation: vi.fn(async () => ({
    id: '00000000-0000-0000-0000-0000000000a1',
    trigger_source: 'banter',
    trigger_event: 'message.posted',
  })),
  duplicateAutomation: vi.fn(async () => ({ id: '00000000-0000-0000-0000-0000000000a2' })),
}));

vi.mock('../src/services/automation.service.js', () => ({
  createAutomation,
  duplicateAutomation,
  validateActionTools: vi.fn(),
  validateActionParameters: vi.fn(async () => ({ valid: true, warnings: [] })),
}));

const ORG_ID = '00000000-0000-0000-0000-000000000001';

const automationBody = {
  name: 'watch everything',
  trigger_source: 'banter',
  trigger_event: 'message.posted',
  conditions: [{ sort_order: 0, field: 'message.id', operator: 'equals', value: 'never' }],
  actions: [{ sort_order: 0, mcp_tool: 'get_server_info', parameters: {} }],
};

async function buildApp(role: string) {
  const app = Fastify();
  // The permissions resolver in warn mode never blocks.
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as any).user = {
      id: '00000000-0000-0000-0000-000000000077',
      org_id: ORG_ID,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  const { default: automationRoutes } = await import('../src/routes/automation.routes.js');
  const { default: templateRoutes } = await import('../src/routes/template.routes.js');
  await app.register(automationRoutes, { prefix: '/v1' });
  await app.register(templateRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

describe('who may create automations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  for (const role of ['viewer', 'guest']) {
    it(`POST /v1/automations on banter:message.posted as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({ method: 'POST', url: '/v1/automations', payload: automationBody });
      expect(createAutomation).not.toHaveBeenCalled();
      expect([401, 403]).toContain(res.statusCode);
      await app.close();
    });

    it(`POST /v1/automations/:id/duplicate as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/automations/00000000-0000-0000-0000-0000000000a1/duplicate',
      });
      expect(duplicateAutomation).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      await app.close();
    });

    it(`POST /v1/templates/:id/instantiate as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/templates/any-template/instantiate',
        payload: {},
      });
      expect(createAutomation).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      await app.close();
    });
  }

  it.each(['member', 'admin', 'owner'])('a %s creates an automation', async (role) => {
    const app = await buildApp(role);
    const res = await app.inject({ method: 'POST', url: '/v1/automations', payload: automationBody });
    expect(res.statusCode).toBe(201);
    expect(createAutomation).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
