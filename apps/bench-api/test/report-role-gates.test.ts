import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Creating, sending and deleting scheduled reports is org-admin work
// (docs/apps/bench/help.md). The routes check the org role themselves, next to
// requireCan, so the rule holds when requireCan does not block (a no-op here,
// as in 'warn' mode) and for browser sessions, which carry no API-key scope.

const ORG = '41414141-4141-4141-8141-414141414141';
const REPORT = '42424242-4242-4242-8242-424242424242';
const DASHBOARD = '43434343-4343-4343-8343-434343434343';

const svc = vi.hoisted(() => ({
  createReport: vi.fn(async () => ({ id: 'r1' })),
  sendReportNow: vi.fn(async () => ({ queued: true })),
  listReports: vi.fn(async () => []),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/report.service.js', () => svc);

import reportRoutes from '../src/routes/reports.routes.js';

let currentRole = 'member';

const body = {
  dashboard_id: DASHBOARD,
  name: 'Weekly',
  cron_expression: '0 9 * * 1',
  delivery_method: 'email',
  delivery_target: 'team@example.com',
};

describe('Bench scheduled reports check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '44444444-4444-4444-8444-444444444444',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(reportRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot create a report or send one now`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/reports', payload: body });
      expect(create.statusCode).toBe(403);
      const send = await app.inject({ method: 'POST', url: `/reports/${REPORT}/send-now` });
      expect(send.statusCode).toBe(403);
      expect(svc.createReport).not.toHaveBeenCalled();
      expect(svc.sendReportNow).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can create a report and send it now`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/reports', payload: body });
      expect(create.statusCode).toBe(201);
      const send = await app.inject({ method: 'POST', url: `/reports/${REPORT}/send-now` });
      expect(send.statusCode).toBe(200);
    });
  }

  it('any member can still list reports', async () => {
    currentRole = 'viewer';
    const res = await app.inject({ method: 'GET', url: '/reports' });
    expect(res.statusCode).toBe(200);
  });
});
