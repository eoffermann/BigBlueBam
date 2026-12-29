import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Slack import is org administration: owners, admins and SuperUsers only.
// The routes check the org role directly, so a member, viewer or guest is
// refused even while requireCan runs in 'warn' mode and never blocks.

const ORG = '51515151-5151-4515-8515-515151515151';

const h = vi.hoisted(() => {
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
  return {
    user: null as Record<string, unknown> | null,
    db: {
      select: vi.fn(() => chain([])),
      insert: vi.fn(() => chain([])),
      update: vi.fn(() => chain([])),
      delete: vi.fn(() => chain([])),
      execute: vi.fn(async () => []),
    },
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 'x'.repeat(32),
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY: 'minioadmin',
    S3_SECRET_KEY: 'minioadmin',
    S3_BUCKET: 'banter-uploads',
    S3_REGION: 'us-east-1',
    BANTER_SLACK_IMPORT_MAX_BYTES: 5_368_709_120,
    BBB_PERMISSIONS_ENFORCE: 'warn',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: h.db, connection: { end: vi.fn() } }));
vi.mock('../src/services/audit.js', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('minio', () => ({
  Client: vi.fn().mockImplementation(() => ({
    bucketExists: vi.fn().mockResolvedValue(true),
    makeBucket: vi.fn().mockResolvedValue(undefined),
    putObject: vi.fn().mockResolvedValue(undefined),
    getObject: vi.fn().mockResolvedValue(null),
  })),
}));
vi.mock('ioredis', () => ({
  default: vi.fn().mockImplementation(() => ({ publish: vi.fn(), ping: vi.fn() })),
}));
vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: vi.fn() })),
}));

import slackImportRoutes from '../src/routes/slack-import.routes.js';

describe('Slack import routes are limited to org owners and admins', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = h.user;
    });
    await app.register(slackImportRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  const asRole = (role: string, isSuperuser = false) => {
    h.user = {
      id: '52525252-5252-4525-8525-525252525252',
      org_id: ORG,
      active_org_id: ORG,
      role,
      is_superuser: isSuperuser,
      api_key_scope: null,
    };
  };

  for (const role of ['guest', 'viewer', 'member']) {
    it(`a ${role} cannot list or start imports`, async () => {
      asRole(role);
      const list = await app.inject({ method: 'GET', url: '/v1/admin/import/slack/' });
      expect(list.statusCode).toBe(403);
      const start = await app.inject({
        method: 'POST',
        url: '/v1/admin/import/slack/53535353-5353-4535-8535-535353535353/start',
        payload: {},
      });
      expect(start.statusCode).toBe(403);
    });
  }

  for (const role of ['owner', 'admin']) {
    it(`an org ${role} can list imports`, async () => {
      asRole(role);
      const res = await app.inject({ method: 'GET', url: '/v1/admin/import/slack/' });
      expect(res.statusCode).toBe(200);
    });
  }

  it('a SuperUser can list imports', async () => {
    asRole('member', true);
    const res = await app.inject({ method: 'GET', url: '/v1/admin/import/slack/' });
    expect(res.statusCode).toBe(200);
  });
});
