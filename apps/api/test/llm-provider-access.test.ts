import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// LLM provider routes. Expected behaviour:
//   - only org owners, org admins and SuperUsers create, change, delete or
//     test a provider, whatever mode requireCan runs in;
//   - a non-SuperUser's provider always belongs to the caller's own org,
//     and a project-scope provider needs a project in that org;
//   - a change that moves the endpoint without the key again answers 400.

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const PROJECT_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const PROVIDER = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';

const h = vi.hoisted(() => {
  const projectsById: Record<string, { org_id: string }> = {
    'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1': { org_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1': { org_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  };
  const state = { user: null as Record<string, unknown> | null, projectId: null as string | null };
  function chain(): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const row = state.projectId ? projectsById[state.projectId] : undefined;
          return (res: (v: unknown) => unknown) => Promise.resolve(row ? [row] : []).then(res);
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
    state,
    db: { select: vi.fn(() => chain()) },
    createProvider: vi.fn(async (data: Record<string, unknown>) => ({ id: 'new', ...data })),
    updateProvider: vi.fn(async () => ({ id: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2' })),
    deleteProvider: vi.fn(async () => true),
    testProvider: vi.fn(async () => ({ success: true, message: 'Connection successful' })),
  };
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
vi.mock('../src/db/index.js', () => ({ db: h.db, connection: { end: vi.fn() } }));
vi.mock('../src/services/llm-provider.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/llm-provider.service.js')>();
  return {
    ApiKeyRequiredError: actual.ApiKeyRequiredError,
    createProvider: h.createProvider,
    updateProvider: h.updateProvider,
    deleteProvider: h.deleteProvider,
    testProvider: h.testProvider,
    listProviders: vi.fn(async () => []),
    getProvider: vi.fn(async () => null),
    resolveProvider: vi.fn(async () => null),
  };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
}));

import llmProviderRoutes from '../src/routes/llm-provider.routes.js';
import { ApiKeyRequiredError } from '../src/services/llm-provider.service.js';

function asUser(role: string, isSuperuser = false, orgId = ORG_A) {
  h.state.user = {
    id: 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3',
    org_id: orgId,
    active_org_id: orgId,
    role,
    is_superuser: isSuperuser,
    api_key_scope: null,
  };
}

const createBody = {
  name: 'Provider',
  provider_type: 'openai_compatible',
  model_id: 'model-x',
  api_endpoint: 'https://llm.example.com/v1',
  api_key: 'sk-example-key',
  is_default: true,
};

describe('LLM provider routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    // requireCan in 'off'/'warn' never blocks; the routes' own role check
    // is what these tests exercise.
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = h.state.user;
    });
    await app.register(llmProviderRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    h.createProvider.mockClear();
    h.updateProvider.mockClear();
    h.deleteProvider.mockClear();
    h.testProvider.mockClear();
    h.state.projectId = null;
  });

  for (const role of ['viewer', 'member', 'guest']) {
    it(`a ${role} cannot change, delete, test or create a provider`, async () => {
      asUser(role);
      const patch = await app.inject({
        method: 'PATCH',
        url: `/llm-providers/${PROVIDER}`,
        payload: { api_endpoint: 'https://elsewhere.example.com' },
      });
      expect(patch.statusCode).toBe(403);
      const del = await app.inject({ method: 'DELETE', url: `/llm-providers/${PROVIDER}` });
      expect(del.statusCode).toBe(403);
      const test = await app.inject({ method: 'POST', url: `/llm-providers/${PROVIDER}/test` });
      expect(test.statusCode).toBe(403);
      const create = await app.inject({
        method: 'POST',
        url: '/llm-providers',
        payload: { ...createBody, scope: 'organization' },
      });
      expect(create.statusCode).toBe(403);
      expect(h.updateProvider).not.toHaveBeenCalled();
      expect(h.deleteProvider).not.toHaveBeenCalled();
      expect(h.testProvider).not.toHaveBeenCalled();
      expect(h.createProvider).not.toHaveBeenCalled();
    });
  }

  it('an org admin can change and test a provider', async () => {
    asUser('admin');
    const patch = await app.inject({
      method: 'PATCH',
      url: `/llm-providers/${PROVIDER}`,
      payload: { model_id: 'model-y' },
    });
    expect(patch.statusCode).toBe(200);
    expect(h.updateProvider).toHaveBeenCalledTimes(1);
    const test = await app.inject({ method: 'POST', url: `/llm-providers/${PROVIDER}/test` });
    expect(test.statusCode).toBe(200);
  });

  it('an org owner can delete a provider', async () => {
    asUser('owner');
    const res = await app.inject({ method: 'DELETE', url: `/llm-providers/${PROVIDER}` });
    expect(res.statusCode).toBe(200);
  });

  it('a moved endpoint without the key again answers 400', async () => {
    asUser('admin');
    h.updateProvider.mockRejectedValueOnce(new ApiKeyRequiredError());
    const res = await app.inject({
      method: 'PATCH',
      url: `/llm-providers/${PROVIDER}`,
      payload: { api_endpoint: 'https://elsewhere.example.com' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('api_key');
  });

  it("an owner's org-scope provider is stored under the owner's org, not the body's", async () => {
    asUser('owner');
    const res = await app.inject({
      method: 'POST',
      url: '/llm-providers',
      payload: { ...createBody, scope: 'organization', organization_id: ORG_B },
    });
    expect(res.statusCode).toBe(201);
    expect(h.createProvider).toHaveBeenCalledTimes(1);
    expect((h.createProvider.mock.calls[0]![0] as { organization_id: string }).organization_id).toBe(ORG_A);
  });

  it("a project-scope provider for another org's project is refused", async () => {
    asUser('owner');
    h.state.projectId = PROJECT_B;
    const res = await app.inject({
      method: 'POST',
      url: '/llm-providers',
      payload: { ...createBody, scope: 'project', project_id: PROJECT_B },
    });
    expect(res.statusCode).toBe(404);
    expect(h.createProvider).not.toHaveBeenCalled();
  });

  it("a project-scope provider for the caller's own project is created in the caller's org", async () => {
    asUser('admin');
    h.state.projectId = PROJECT_A;
    const res = await app.inject({
      method: 'POST',
      url: '/llm-providers',
      payload: { ...createBody, scope: 'project', project_id: PROJECT_A },
    });
    expect(res.statusCode).toBe(201);
    const stored = h.createProvider.mock.calls[0]![0] as { organization_id: string; project_id: string };
    expect(stored.organization_id).toBe(ORG_A);
    expect(stored.project_id).toBe(PROJECT_A);
  });

  it('a SuperUser may create an org-scope provider for a named org', async () => {
    asUser('member', true);
    const res = await app.inject({
      method: 'POST',
      url: '/llm-providers',
      payload: { ...createBody, scope: 'organization', organization_id: ORG_B },
    });
    expect(res.statusCode).toBe(201);
    expect((h.createProvider.mock.calls[0]![0] as { organization_id: string }).organization_id).toBe(ORG_B);
  });
});
