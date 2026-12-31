import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Bearing read route enforces the read permission the catalog defines
// for it (bearing.goal.list, bearing.key_result.get, bearing.period.list,
// the report and export ids, ...), so the role defaults decide who reads
// goals, key results, periods, reports and exports, exactly as they do for
// writes. The built-in Guest role holds none of these grants; Viewer holds
// them all. The permissions plugin runs in 'on' mode against a resolver stub
// that answers the way the built-in defaults do.

const ORG = '71717171-7171-4171-8171-717171717171';
const CALLER = '72727272-7272-4272-8272-727272727272';
const GOAL = '73737373-7373-4373-8373-737373737373';
const KR = '74747474-7474-4474-8474-747474747474';
const PERIOD = '75757575-7575-4575-8575-757575757575';

const { svc } = vi.hoisted(() => ({
  svc: {
    listGoals: vi.fn(async () => ({ data: [], meta: { next_cursor: null, has_more: false } })),
    getGoal: vi.fn(async () => ({ id: 'g' })),
    listUpdates: vi.fn(async () => ({ data: [] })),
    listWatchers: vi.fn(async () => ({ data: [] })),
    addWatcher: vi.fn(async () => ({ id: 'w', user_id: '72727272-7272-4272-8272-727272727272' })),
    getGoalHistory: vi.fn(async () => ({ data: [] })),
    // Resolves only goals in the caller's org.
    getGoalById: vi.fn(async (id: string, orgId: string) =>
      id === '73737373-7373-4373-8373-737373737373' && orgId === '71717171-7171-4171-8171-717171717171'
        ? { id }
        : null,
    ),
    listKeyResults: vi.fn(async () => ({ data: [] })),
    getKeyResultWithOrgCheck: vi.fn(async () => ({ id: 'kr' })),
    listLinks: vi.fn(async () => ({ data: [] })),
    getHistory: vi.fn(async () => ({ data: [] })),
    listPeriods: vi.fn(async () => ({ data: [] })),
    getPeriod: vi.fn(async () => ({ id: 'p' })),
    generatePeriodReportData: vi.fn(async () => ({})),
    generatePeriodReport: vi.fn(async () => ({})),
    generateAtRiskReport: vi.fn(async () => ({})),
    generateOwnerReport: vi.fn(async () => ({})),
    goalAccess: vi.fn(),
  },
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
// The per-goal org check reads the database; here it attaches the goal, as
// it does for one in the caller's org.
vi.mock('../src/middleware/authorize.js', () => ({
  requireGoalAccess: () => async (request: FastifyRequest) => {
    svc.goalAccess();
    (request as unknown as { goal: unknown }).goal = {
      id: '73737373-7373-4373-8373-737373737373',
      organization_id: '71717171-7171-4171-8171-717171717171',
    };
  },
  requireGoalEditAccess: () => async () => {},
  requireKeyResultGoalAccess: () => async () => {},
}));
vi.mock('../src/services/goal.service.js', () => ({
  listGoals: svc.listGoals,
  getGoal: svc.getGoal,
  listUpdates: svc.listUpdates,
  listWatchers: svc.listWatchers,
  addWatcher: svc.addWatcher,
  getGoalHistory: svc.getGoalHistory,
  getGoalById: svc.getGoalById,
}));
vi.mock('../src/services/key-result.service.js', () => ({
  listKeyResults: svc.listKeyResults,
  getKeyResultWithOrgCheck: svc.getKeyResultWithOrgCheck,
  listLinks: svc.listLinks,
  getHistory: svc.getHistory,
}));
vi.mock('../src/services/period.service.js', () => ({ listPeriods: svc.listPeriods, getPeriod: svc.getPeriod }));
vi.mock('../src/services/report-generator.js', () => ({
  generatePeriodReportData: svc.generatePeriodReportData,
  generatePeriodReport: svc.generatePeriodReport,
  generateAtRiskReport: svc.generateAtRiskReport,
  generateOwnerReport: svc.generateOwnerReport,
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  loadActor: vi.fn(async () => ({ id: 'a', name: 'A', email: 'a@example.com' })),
  loadOrg: vi.fn(async () => ({ id: 'o', name: 'O', slug: 'o' })),
  loadGoal: vi.fn(async () => null),
  loadKeyResult: vi.fn(async () => null),
  loadPeriod: vi.fn(async () => ({ id: 'p', name: 'P' })),
  buildGoalUrl: vi.fn(() => ''),
  buildKeyResultUrl: vi.fn(() => ''),
}));

import goalRoutes from '../src/routes/goals.js';
import keyResultRoutes from '../src/routes/key-results.js';
import periodRoutes from '../src/routes/periods.js';
import reportRoutes from '../src/routes/reports.js';

let currentRole = 'guest';
const checked: string[] = [];

// Built-in defaults: the Bearing read ids allow Owner, Admin, Member and
// Viewer and deny Guest; the create ids (bearing.goal_watcher.create) allow
// Owner, Admin and Member and deny Viewer and Guest.
function decisionFor(role: string, permission: string): 'allow' | 'deny' {
  if (permission.endsWith('.create')) return role === 'guest' || role === 'viewer' ? 'deny' : 'allow';
  return role === 'guest' ? 'deny' : 'allow';
}

const reads: Array<{ url: string; permission: string; fn: ReturnType<typeof vi.fn> }> = [
  { url: '/goals', permission: 'bearing.goal.list', fn: svc.listGoals },
  { url: `/goals/${GOAL}`, permission: 'bearing.goal.get', fn: svc.getGoal },
  { url: `/goals/${GOAL}/updates`, permission: 'bearing.goal_update.get', fn: svc.listUpdates },
  { url: `/goals/${GOAL}/watchers`, permission: 'bearing.goal_watcher.get', fn: svc.listWatchers },
  { url: `/goals/${GOAL}/history`, permission: 'bearing.goal_history.get', fn: svc.getGoalHistory },
  { url: `/goals/${GOAL}/key-results`, permission: 'bearing.goal_key_result.get', fn: svc.listKeyResults },
  { url: `/key-results/${KR}`, permission: 'bearing.key_result.get', fn: svc.getKeyResultWithOrgCheck },
  { url: `/key-results/${KR}/links`, permission: 'bearing.key_result_link.get', fn: svc.listLinks },
  { url: `/key-results/${KR}/history`, permission: 'bearing.key_result_history.get', fn: svc.getHistory },
  { url: '/periods', permission: 'bearing.period.list', fn: svc.listPeriods },
  { url: `/periods/${PERIOD}`, permission: 'bearing.period.get', fn: svc.getPeriod },
  { url: `/periods/${PERIOD}/report`, permission: 'bearing.period_report.get', fn: svc.generatePeriodReportData },
  { url: `/reports/period/${PERIOD}`, permission: 'bearing.report_period.get', fn: svc.generatePeriodReport },
  { url: '/reports/at-risk', permission: 'bearing.report_at_risk.list', fn: svc.generateAtRiskReport },
  { url: `/reports/owner/${CALLER}`, permission: 'bearing.report_owner.get', fn: svc.generateOwnerReport },
  { url: '/goals/export', permission: 'bearing.goal.list', fn: svc.listGoals },
  { url: '/key-results/export', permission: 'bearing.key_result.list', fn: svc.listGoals },
];

describe('Bearing read routes enforce the read permission', () => {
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
    app.decorate('redis', {} as never);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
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
    await app.register(reportRoutes);
    await app.register(goalRoutes);
    await app.register(keyResultRoutes);
    await app.register(periodRoutes);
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
      // The permission is decided before the goal is looked up.
      expect(svc.goalAccess).not.toHaveBeenCalled();
    });

    it(`the viewer role reads GET ${r.url}`, async () => {
      currentRole = 'viewer';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(r.permission);
      expect(r.fn).toHaveBeenCalled();
    });
  }

  // Watching a goal mails its title, status and progress to the watcher on
  // every status change, so adding a watcher needs an org member (in every
  // enforcement mode) and enforces its create id, both before the goal is
  // looked up.
  for (const role of ['guest', 'viewer']) {
    it(`the ${role} role is denied adding a watcher at POST /goals/:id/watchers`, async () => {
      currentRole = role;
      const res = await app.inject({
        method: 'POST',
        url: `/goals/${GOAL}/watchers`,
        payload: { user_id: CALLER },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(res.json().error.details[0].required_role).toBe('member');
      expect(svc.addWatcher).not.toHaveBeenCalled();
      expect(svc.goalAccess).not.toHaveBeenCalled();
    });
  }

  it('the member role adds a watcher at POST /goals/:id/watchers', async () => {
    currentRole = 'member';
    const res = await app.inject({
      method: 'POST',
      url: `/goals/${GOAL}/watchers`,
      payload: { user_id: CALLER },
    });
    expect(res.statusCode).toBe(201);
    expect(checked).toContain('bearing.goal_watcher.create');
    expect(svc.addWatcher).toHaveBeenCalledWith(GOAL, CALLER, ORG);
  });

  // POST /reports/generate returns the same reports as the GET report routes,
  // so each report type enforces the read id of its GET twin, behind an org
  // viewer floor that refuses a guest in every enforcement mode.
  const generated: Array<{ body: Record<string, unknown>; permission: string; fn: ReturnType<typeof vi.fn> }> = [
    { body: { type: 'period', period_id: PERIOD }, permission: 'bearing.report_period.get', fn: svc.generatePeriodReport },
    { body: { type: 'at_risk' }, permission: 'bearing.report_at_risk.list', fn: svc.generateAtRiskReport },
    { body: { type: 'owner', user_id: CALLER }, permission: 'bearing.report_owner.get', fn: svc.generateOwnerReport },
  ];
  for (const g of generated) {
    it(`the guest role is denied the ${String(g.body.type)} report at POST /reports/generate (${g.permission})`, async () => {
      currentRole = 'guest';
      const res = await app.inject({ method: 'POST', url: '/reports/generate', payload: g.body });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(res.json().error.details[0].required_role).toBe('viewer');
      expect(g.fn).not.toHaveBeenCalled();
    });

    it(`the viewer role generates the ${String(g.body.type)} report at POST /reports/generate`, async () => {
      currentRole = 'viewer';
      const res = await app.inject({ method: 'POST', url: '/reports/generate', payload: g.body });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(g.permission);
      expect(g.fn).toHaveBeenCalled();
    });
  }

  it("the key-result export for one goal covers only a goal in the caller's org", async () => {
    currentRole = 'viewer';
    const elsewhere = '76767676-7676-4676-8676-767676767676';
    const res = await app.inject({ method: 'GET', url: `/key-results/export?goal_id=${elsewhere}` });
    expect(res.statusCode).toBe(404);
    expect(svc.listKeyResults).not.toHaveBeenCalled();

    const own = await app.inject({ method: 'GET', url: `/key-results/export?goal_id=${GOAL}` });
    expect(own.statusCode).toBe(200);
    expect(svc.listKeyResults).toHaveBeenCalledWith(GOAL);
  });
});
