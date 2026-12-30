import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Execution history holds a copy of each triggering event, so it is shown
// only to people allowed to see an automation's runs: its owner, the person
// its actions run as, org admins and owners, and SuperUsers. Guests are
// refused at the route, whatever the permissions resolver says; so are
// viewers, except on the org-wide list, which the service narrows.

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

const DM_TEXT = 'private DM between two other users';

const { listOrgExecutions, getExecution, listExecutions, retryExecution } = vi.hoisted(() => ({
  listOrgExecutions: vi.fn(),
  getExecution: vi.fn(),
  listExecutions: vi.fn(),
  retryExecution: vi.fn(),
}));

vi.mock('../src/services/execution.service.js', () => ({
  listExecutions,
  getExecution,
  listOrgExecutions,
  retryExecution,
}));

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const USER_ID = '00000000-0000-0000-0000-000000000077';

async function buildApp(role: string) {
  const app = Fastify();
  // The permissions resolver in warn mode never blocks.
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as any).user = {
      id: USER_ID,
      org_id: ORG_ID,
      role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  const { default: executionRoutes } = await import('../src/routes/execution.routes.js');
  await app.register(executionRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

describe('bolt execution history access', () => {
  beforeEach(() => {
    vi.resetModules();
    listOrgExecutions.mockReset();
    getExecution.mockReset();
    listOrgExecutions.mockResolvedValue({
      data: [
        {
          id: '00000000-0000-0000-0000-0000000000e1',
          automation_id: '00000000-0000-0000-0000-0000000000a1',
          trigger_event: { message: { content: DM_TEXT }, channel: { type: 'dm' } },
        },
      ],
      meta: { next_cursor: null, has_more: false },
    });
    getExecution.mockResolvedValue({
      id: '00000000-0000-0000-0000-0000000000e1',
      automation_id: '00000000-0000-0000-0000-0000000000a1',
      trigger_event: { message: { content: DM_TEXT }, channel: { type: 'dm' } },
      steps: [],
    });
  });

  it('GET /v1/executions as guest is refused', async () => {
    const app = await buildApp('guest');
    const res = await app.inject({ method: 'GET', url: '/v1/executions' });
    expect(res.body).not.toContain(DM_TEXT);
    expect(res.statusCode).toBe(403);
    expect(listOrgExecutions).not.toHaveBeenCalled();
    await app.close();
  });

  // The org-wide list follows the bolt.execution.list grant (Viewer allowed);
  // the service narrows it to no runs for a viewer (execution-list-viewer.test.ts).
  it('GET /v1/executions as viewer is listed as the viewer', async () => {
    const app = await buildApp('viewer');
    const res = await app.inject({ method: 'GET', url: '/v1/executions' });
    expect(res.statusCode).toBe(200);
    expect(listOrgExecutions).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { id: USER_ID, role: 'viewer', is_superuser: false } }),
    );
    await app.close();
  });

  for (const role of ['viewer', 'guest']) {
    it(`GET /v1/executions/:id as ${role} is refused`, async () => {
      const app = await buildApp(role);
      const res = await app.inject({
        method: 'GET',
        url: '/v1/executions/00000000-0000-0000-0000-0000000000e1',
      });
      expect(res.body).not.toContain(DM_TEXT);
      expect([403, 404]).toContain(res.statusCode);
      expect(getExecution).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it('an org admin lists org-wide executions', async () => {
    const app = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/v1/executions' });
    expect(res.statusCode).toBe(200);
    expect(listOrgExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        viewer: { id: USER_ID, role: 'admin', is_superuser: false },
      }),
    );
    await app.close();
  });

  it('a member lists executions, narrowed to the automations they may see', async () => {
    const app = await buildApp('member');
    const res = await app.inject({ method: 'GET', url: '/v1/executions' });
    expect(res.statusCode).toBe(200);
    expect(listOrgExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        viewer: { id: USER_ID, role: 'member', is_superuser: false },
      }),
    );
    await app.close();
  });

  describe('per-automation history and retry', () => {
    const AUTOMATION_ID = '00000000-0000-0000-0000-0000000000a1';
    const OTHER_OWNER = '00000000-0000-0000-0000-0000000000aa';

    async function stageAutomation(createdBy: string, actionsUpdatedBy: string | null = null) {
      const { db } = await import('../src/db/index.js');
      const chain: any = {};
      for (const m of ['from', 'where', 'limit']) chain[m] = vi.fn(() => chain);
      chain.then = (resolve: (v: unknown) => void) =>
        resolve([
          {
            id: AUTOMATION_ID,
            org_id: ORG_ID,
            created_by: createdBy,
            actions_updated_by: actionsUpdatedBy,
          },
        ]);
      (db.select as any).mockImplementation(() => chain);
    }

    beforeEach(() => {
      listExecutions.mockReset();
      retryExecution.mockReset();
      listExecutions.mockResolvedValue({ data: [], meta: { next_cursor: null, has_more: false } });
      retryExecution.mockResolvedValue({ id: 'new', content_hidden: false });
    });

    it("GET /v1/automations/:id/executions by a member who does not own it is refused", async () => {
      await stageAutomation(OTHER_OWNER);
      const app = await buildApp('member');
      const res = await app.inject({
        method: 'GET',
        url: `/v1/automations/${AUTOMATION_ID}/executions`,
      });
      expect(res.statusCode).toBe(403);
      expect(listExecutions).not.toHaveBeenCalled();
      await app.close();
    });

    it('GET /v1/automations/:id/executions by the owner is allowed', async () => {
      await stageAutomation(USER_ID);
      const app = await buildApp('member');
      const res = await app.inject({
        method: 'GET',
        url: `/v1/automations/${AUTOMATION_ID}/executions`,
      });
      expect(res.statusCode).toBe(200);
      expect(listExecutions).toHaveBeenCalledWith(
        expect.objectContaining({ viewer: { id: USER_ID, role: 'member', is_superuser: false } }),
      );
      await app.close();
    });

    it('GET /v1/automations/:id/executions by the person the actions run as is allowed', async () => {
      await stageAutomation(OTHER_OWNER, USER_ID);
      const app = await buildApp('member');
      const res = await app.inject({
        method: 'GET',
        url: `/v1/automations/${AUTOMATION_ID}/executions`,
      });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it('POST /v1/executions/:id/retry passes the caller so the service can refuse a non-owner', async () => {
      const app = await buildApp('member');
      const res = await app.inject({
        method: 'POST',
        url: '/v1/executions/00000000-0000-0000-0000-0000000000e1/retry',
      });
      expect(res.statusCode).toBe(201);
      expect(retryExecution).toHaveBeenCalledWith(
        '00000000-0000-0000-0000-0000000000e1',
        ORG_ID,
        { id: USER_ID, role: 'member', is_superuser: false },
      );
      await app.close();
    });

    for (const role of ['viewer', 'guest']) {
      it(`POST /v1/executions/:id/retry as ${role} is refused`, async () => {
        const app = await buildApp(role);
        const res = await app.inject({
          method: 'POST',
          url: '/v1/executions/00000000-0000-0000-0000-0000000000e1/retry',
        });
        expect(res.statusCode).toBe(403);
        expect(retryExecution).not.toHaveBeenCalled();
        await app.close();
      });
    }
  });

  it('a member gets a 404 for an execution the service does not return to them', async () => {
    getExecution.mockResolvedValue(null);
    const app = await buildApp('member');
    const res = await app.inject({
      method: 'GET',
      url: '/v1/executions/00000000-0000-0000-0000-0000000000e1',
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(DM_TEXT);
    await app.close();
  });
});
