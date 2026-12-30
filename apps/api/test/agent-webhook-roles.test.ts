import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The agent-runner webhook routes (configure, rotate, list deliveries,
// redeliver) refuse viewers and guests at the route, whatever the
// permissions resolver says. Members reach the service, which allows only
// the runner itself or the member who created its service account; the
// route hands it the caller's id and role so it can decide.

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
  // Mirrors the real requireScope: cookie sessions (api_key_scope null) pass.
  requireScope: () => async (request: any) => {
    if (request.user?.api_key_scope === null) return;
  },
}));

const RUNNER_USER = '99999999-9999-9999-9999-999999999999';
const ORG_A = '11111111-1111-1111-1111-111111111111';
const CALLER = '88888888-8888-8888-8888-888888888888';

const { configureWebhook, rotateWebhookSecret, redeliver, listDeliveries } = vi.hoisted(() => ({
  configureWebhook: vi.fn(async () => ({
    ok: false as const,
    code: 'FORBIDDEN' as const,
  })),
  rotateWebhookSecret: vi.fn(async () => ({
    ok: true,
    runner_id: 'runner-1',
    plaintext_secret: 'bbbhk_rotated',
  })),
  redeliver: vi.fn(async () => ({
    ok: true,
    id: 'd1',
    status: 'pending',
    enqueued_job_id: 'j1',
  })),
  listDeliveries: vi.fn(async () => []),
}));

vi.mock('../src/services/agent-webhook.service.js', () => ({
  configureWebhook,
  rotateWebhookSecret,
  redeliver,
  listDeliveries,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'j1' };
    }
    async close() {}
  },
}));

async function buildApp(role: string): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('redis', { set: vi.fn(), publish: vi.fn() } as any);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    (request as any).user = {
      id: CALLER,
      org_id: ORG_A,
      active_org_id: ORG_A,
      role,
      is_superuser: false,
      kind: 'human',
      api_key_scope: null,
    };
  });
  const { default: routes } = await import('../src/routes/agent-webhooks.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

describe('agent runner webhook routes: role floor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  for (const role of ['viewer', 'guest']) {
    it(`configure as ${role} is refused and returns no secret`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/agent-runners/${RUNNER_USER}/webhook`,
        payload: { webhook_url: 'https://receiver.example.com/h', event_filter: ['*'] },
      });
      expect(configureWebhook).not.toHaveBeenCalled();
      expect(res.body).not.toContain('bbbhk_');
      expect(res.statusCode).toBe(403);
      await app.close();
    });

    it(`rotate as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/agent-runners/${RUNNER_USER}/webhook/rotate`,
      });
      expect(rotateWebhookSecret).not.toHaveBeenCalled();
      expect(res.body).not.toContain('bbbhk_');
      expect(res.statusCode).toBe(403);
      await app.close();
    });

    it(`listing deliveries as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({ method: 'GET', url: '/v1/agent-webhook-deliveries' });
      expect(listDeliveries).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      await app.close();
    });

    it(`redeliver as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/agent-webhook-deliveries/00000000-0000-0000-0000-0000000000d1/redeliver',
      });
      expect(redeliver).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      await app.close();
    });
  }

  it('a member reaches the service with their id and role, and a service refusal is a 403', async () => {
    const app = await buildApp('member');
    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-runners/${RUNNER_USER}/webhook`,
      payload: { webhook_url: 'https://receiver.example.com/h', event_filter: ['*'] },
    });
    expect(configureWebhook).toHaveBeenCalledWith(
      RUNNER_USER,
      { id: CALLER, org_id: ORG_A, role: 'member', is_superuser: false },
      expect.anything(),
      expect.anything(),
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('bbbhk_');
    await app.close();
  });

  it('a redelivery to a URL configured after the delivery is refused with 409', async () => {
    redeliver.mockResolvedValueOnce({ ok: false, code: 'TARGET_CHANGED' } as any);
    const app = await buildApp('admin');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/agent-webhook-deliveries/00000000-0000-0000-0000-0000000000d1/redeliver',
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('an org admin lists deliveries', async () => {
    const app = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/v1/agent-webhook-deliveries' });
    expect(res.statusCode).toBe(200);
    expect(listDeliveries).toHaveBeenCalledWith(
      { id: CALLER, org_id: ORG_A, role: 'admin', is_superuser: false },
      expect.anything(),
    );
    await app.close();
  });
});
