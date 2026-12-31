import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Bolt read route enforces the read permission the catalog defines for
// it (bolt.automation.list, bolt.template.list, bolt.event.list, ...), so the
// role defaults decide who reads automation definitions, templates and the
// event catalog, exactly as they do for writes. The built-in Guest role holds
// none of these grants; Viewer holds them all. Run history keeps its own
// role rule on top (members and above). The permissions plugin runs in 'on'
// mode against a resolver stub that answers the way the built-in defaults do.

const ORG = '61616161-6161-4161-8161-616161616161';
const CALLER = '62626262-6262-4262-8262-626262626262';
const AUTOMATION = '63636363-6363-4363-8363-636363636363';
const EVENT = '64646464-6464-4464-8464-646464646464';

const { svc } = vi.hoisted(() => ({
  svc: {
    listAutomations: vi.fn(async () => ({ data: [], meta: { next_cursor: null, has_more: false } })),
    getStats: vi.fn(async () => ({ total: 0 })),
    getAutomationByName: vi.fn(async () => null),
    getAutomation: vi.fn(async () => ({ id: 'a' })),
    listAutomationVersions: vi.fn(async () => []),
    listTemplates: vi.fn(() => []),
    automationAccess: vi.fn(),
    getTraceByEventId: vi.fn(async () => []),
    listRecentEvents: vi.fn(async () => []),
    testAutomation: vi.fn(async () => ({ conditions_met: true, log: [] })),
  },
}));

vi.mock('../src/db/index.js', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn(), execute: vi.fn() },
  connection: { end: vi.fn() },
}));
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    MCP_INTERNAL_URL: 'http://mcp-server:3001',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/services/automation.service.js', () => ({
  listAutomations: svc.listAutomations,
  getStats: svc.getStats,
  getAutomationByName: svc.getAutomationByName,
  getAutomation: svc.getAutomation,
  listAutomationVersions: svc.listAutomationVersions,
  testAutomation: svc.testAutomation,
  validateActionTools: vi.fn(),
  validateActionParameters: vi.fn(async () => ({ valid: true, warnings: [] })),
}));
vi.mock('../src/services/template.service.js', () => ({ listTemplates: svc.listTemplates }));
vi.mock('../src/services/event-trace.service.js', () => ({
  getTraceByEventId: svc.getTraceByEventId,
  listRecentEvents: svc.listRecentEvents,
}));
// The per-automation org check reads the database; here it attaches the
// automation, as it does for one in the caller's org.
vi.mock('../src/middleware/authorize.js', () => ({
  requireAutomationAccess: () => async (request: FastifyRequest) => {
    svc.automationAccess();
    (request as unknown as { automation: unknown }).automation = {
      id: '63636363-6363-4363-8363-636363636363',
      org_id: '61616161-6161-4161-8161-616161616161',
      created_by: '62626262-6262-4262-8262-626262626262',
    };
  },
  requireAutomationEditAccess: () => async () => {},
}));

import automationRoutes from '../src/routes/automation.routes.js';
import templateRoutes from '../src/routes/template.routes.js';
import eventRoutes from '../src/routes/event.routes.js';
import observabilityRoutes from '../src/routes/observability.routes.js';

let currentRole = 'guest';
const checked: string[] = [];

// Built-in defaults: the Bolt read ids allow Owner, Admin, Member and Viewer
// and deny Guest; the create ids (bolt.automation_test.create) allow Owner,
// Admin and Member and deny Viewer and Guest.
function decisionFor(role: string, permission: string): 'allow' | 'deny' {
  if (permission.endsWith('.create')) return role === 'guest' || role === 'viewer' ? 'deny' : 'allow';
  return role === 'guest' ? 'deny' : 'allow';
}

const reads: Array<{ url: string; permission: string; fn: ReturnType<typeof vi.fn> }> = [
  { url: '/automations', permission: 'bolt.automation.list', fn: svc.listAutomations },
  { url: '/automations/stats', permission: 'bolt.automation_stat.list', fn: svc.getStats },
  { url: '/automations/by-name/nightly', permission: 'bolt.automation_by_name.get', fn: svc.getAutomationByName },
  { url: `/automations/${AUTOMATION}`, permission: 'bolt.automation.get', fn: svc.getAutomation },
  { url: `/automations/${AUTOMATION}/versions`, permission: 'bolt.automation_version.get', fn: svc.listAutomationVersions },
  { url: '/templates', permission: 'bolt.template.list', fn: svc.listTemplates },
  { url: '/events', permission: 'bolt.event.list', fn: vi.fn() },
  { url: '/events/bond', permission: 'bolt.event.get', fn: vi.fn() },
  { url: '/actions', permission: 'bolt.action.list', fn: vi.fn() },
];

describe('Bolt read routes enforce the read permission', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id: string };
      checked.push(body.permission_id);
      return new Response(JSON.stringify({ data: { decision: decisionFor(currentRole, body.permission_id) } }), {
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
    await app.register(automationRoutes);
    await app.register(templateRoutes);
    await app.register(eventRoutes);
    await app.register(observabilityRoutes);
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

  for (const r of reads) {
    it(`the guest role is denied GET ${r.url} (${r.permission})`, async () => {
      currentRole = 'guest';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
      expect(checked).toContain(r.permission);
      expect(r.fn).not.toHaveBeenCalled();
      // The permission is decided before the automation is looked up.
      expect(svc.automationAccess).not.toHaveBeenCalled();
    });

    it(`the viewer role reads GET ${r.url}`, async () => {
      currentRole = 'viewer';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(r.permission);
    });
  }

  // A test run replays the automation's conditions (field, operator and
  // expected value) back to the caller, so it needs the definition read id
  // and its own create id, behind an org member floor that holds in every
  // enforcement mode, all decided before the automation is looked up.
  for (const role of ['guest', 'viewer']) {
    it(`the ${role} role is denied a test run at POST /automations/:id/test`, async () => {
      currentRole = role;
      const res = await app.inject({
        method: 'POST',
        url: `/automations/${AUTOMATION}/test`,
        payload: { event: { task: { priority: 'high' } } },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(res.json().error.details[0].required_role).toBe('member');
      expect(svc.testAutomation).not.toHaveBeenCalled();
      expect(svc.automationAccess).not.toHaveBeenCalled();
    });
  }

  it('the member role runs a test at POST /automations/:id/test', async () => {
    currentRole = 'member';
    const res = await app.inject({
      method: 'POST',
      url: `/automations/${AUTOMATION}/test`,
      payload: { event: { task: { priority: 'high' } } },
    });
    expect(res.statusCode).toBe(200);
    expect(checked).toContain('bolt.automation.get');
    expect(checked).toContain('bolt.automation_test.create');
    expect(svc.testAutomation).toHaveBeenCalled();
  });

  // Run history: members and above only, whatever the read grant says.
  for (const url of [`/events/${EVENT}/trace`, '/events/recent']) {
    for (const role of ['guest', 'viewer']) {
      it(`the ${role} role is still refused run history at GET ${url}`, async () => {
        currentRole = role;
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(403);
        expect(svc.getTraceByEventId).not.toHaveBeenCalled();
        expect(svc.listRecentEvents).not.toHaveBeenCalled();
      });
    }

    it(`the member role reads run history at GET ${url}`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
    });
  }
});
