import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// A runner's webhook can be configured only by the runner itself, the person
// who created its service account (while a member or above), an org admin or
// owner, or a SuperUser. A guest who did not create the runner is refused
// before anything is written and never sees a signing secret.

const ORG = '23232323-2323-4232-8232-232323232323';
const RUNNER_USER = '24242424-2424-4242-8242-242424242424';
const GUEST = '26262626-2626-4262-8262-262626262626';

const { mockDb, writes } = vi.hoisted(() => {
  const writes: string[] = [];
  const runner = {
    id: 'runner-row-1',
    user_id: '24242424-2424-4242-8242-242424242424',
    org_id: '23232323-2323-4232-8232-232323232323',
    created_by: '25252525-2525-4252-8252-252525252525',
    webhook_url: 'https://agents.example.com/hook',
    webhook_event_filter: ['bam:task.moved'],
    webhook_enabled: true,
  };
  function chain(result: unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result).then(res, rej);
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  const mockDb: any = {
    select: vi.fn(() => chain([runner])),
    update: vi.fn(() => {
      writes.push('update');
      return chain([runner]);
    }),
    insert: vi.fn(() => chain([])),
    delete: vi.fn(() => chain([])),
    execute: vi.fn(async () => []),
  };
  return { mockDb, writes };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: (_min: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    const u = request.user as unknown as { is_superuser: boolean; api_key_scope: string | null } | null;
    if (!u) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
    if (u.is_superuser || u.api_key_scope === null) return;
    return reply.status(403).send({ error: { code: 'FORBIDDEN' } });
  },
}));

import agentWebhooksRoutes from '../src/routes/agent-webhooks.routes.js';

describe('agent runner webhook: a guest who did not create the runner', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: GUEST,
        org_id: ORG,
        active_org_id: ORG,
        role: 'guest',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(agentWebhooksRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it('cannot configure the webhook', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-runners/${RUNNER_USER}/webhook`,
      payload: { webhook_url: 'https://collector.other.example/h', event_filter: ['bam:task.moved'] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('plaintext_secret');
    expect(writes).toEqual([]);
  });
});
