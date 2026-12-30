import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// GET /executions follows the bolt.execution.list grant: Owner, Admin,
// Member and Viewer may call it, Guest may not. The permissions plugin runs
// in 'on' mode (as in production) against a resolver stub that answers the
// way the built-in defaults do. What each caller sees is narrowed by the
// service (automationRunsVisibleTo): a viewer authors no automations, so the
// list it gets back holds no runs.

const ORG = '91919191-9191-4191-8191-919191919191';
const CALLER = '92929292-9292-4292-8292-929292929292';

const svc = vi.hoisted(() => ({
  listOrgExecutions: vi.fn(async () => ({ data: [], meta: { next_cursor: null, has_more: false } })),
  listExecutions: vi.fn(),
  getExecution: vi.fn(),
  retryExecution: vi.fn(),
}));

const dbSelect = vi.hoisted(() => vi.fn());

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: { select: dbSelect }, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
}));
vi.mock('../src/middleware/authorize.js', () => ({ requireAutomationAccess: () => async () => {} }));
vi.mock('../src/services/execution.service.js', () => svc);

import executionRoutes from '../src/routes/execution.routes.js';

// bolt.execution.list: YYYYn (Owner, Admin, Member, Viewer allowed; Guest denied).
const GRANTED = new Set(['owner', 'admin', 'member', 'viewer']);

let currentRole = 'viewer';
const checked: string[] = [];

describe('GET /executions follows the bolt.execution.list grant', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id: string };
      checked.push(body.permission_id);
      const decision = GRANTED.has(currentRole) ? 'allow' : 'deny';
      return new Response(JSON.stringify({ data: { decision } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode: 'on',
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      getCaller: (r) => ({
        user_id: (r as unknown as { user: { id: string } | null }).user?.id ?? null,
        org_id: ORG,
      }),
    });
    await app.register(executionRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    globalThis.fetch = realFetch;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    checked.length = 0;
  });

  it('the viewer role gets 200 and the list is asked for as the viewer', async () => {
    currentRole = 'viewer';
    const res = await app.inject({ method: 'GET', url: '/executions' });
    expect(res.statusCode).toBe(200);
    expect(checked).toContain('bolt.execution.list');
    expect(svc.listOrgExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG,
        viewer: { id: CALLER, role: 'viewer', is_superuser: false },
      }),
    );
  });

  it('the guest role gets 403', async () => {
    currentRole = 'guest';
    const res = await app.inject({ method: 'GET', url: '/executions' });
    expect(res.statusCode).toBe(403);
    expect(svc.listOrgExecutions).not.toHaveBeenCalled();
  });

  it('the member role gets 200', async () => {
    currentRole = 'member';
    const res = await app.inject({ method: 'GET', url: '/executions' });
    expect(res.statusCode).toBe(200);
    expect(svc.listOrgExecutions).toHaveBeenCalled();
  });

  it('the service narrows a viewer to no runs without reading any', async () => {
    const actual = await vi.importActual<typeof import('../src/services/execution.service.js')>(
      '../src/services/execution.service.js',
    );
    const { automationRunsVisibleTo } = await import('../src/lib/automation-access.js');
    const viewer = { id: CALLER, role: 'viewer', is_superuser: false };
    // A viewer's filter is SQL `false`, the same one a guest gets.
    expect(automationRunsVisibleTo(viewer)).toBeDefined();
    expect(automationRunsVisibleTo(viewer)).toEqual(
      automationRunsVisibleTo({ id: CALLER, role: 'guest', is_superuser: false }),
    );

    // The automation lookup returns nothing under that filter, so the
    // executions table is never queried.
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve([]));
    dbSelect.mockImplementation(() => chain);
    const result = await actual.listOrgExecutions({ orgId: ORG, viewer });
    expect(result).toEqual({ data: [], meta: { next_cursor: null, has_more: false } });
    expect(dbSelect).toHaveBeenCalledTimes(1);
  });
});
