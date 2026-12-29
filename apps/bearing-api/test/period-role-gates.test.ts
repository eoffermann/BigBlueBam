import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Periods are the org-wide time boxes every goal lives in, so creating,
// editing, deleting, activating and completing one is org-admin work. The
// routes check the org role themselves, next to requireCan, so the rule holds
// when requireCan does not block (a no-op here, as in 'warn' mode).

const ORG = '61616161-6161-4161-8161-616161616161';
const PERIOD = '62626262-6262-4262-8262-626262626262';

const svc = vi.hoisted(() => {
  const row = {
    id: '62626262-6262-4262-8262-626262626262',
    name: 'Q1',
    period_type: 'quarter',
    status: 'active',
    starts_at: '2027-01-01',
    ends_at: '2027-03-31',
  };
  return {
    createPeriod: vi.fn(async () => row),
    completePeriod: vi.fn(async () => ({ ...row, status: 'completed' })),
    activatePeriod: vi.fn(async () => row),
    listPeriods: vi.fn(async () => ({ data: [] })),
  };
});

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/period.service.js', () => svc);
vi.mock('../src/services/report-generator.js', () => ({}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  loadActor: vi.fn(async () => ({ id: 'a', name: 'A', email: 'a@example.com' })),
  loadOrg: vi.fn(async () => ({ id: 'o', name: 'O', slug: 'o' })),
}));

import periodRoutes from '../src/routes/periods.js';

let currentRole = 'member';

describe('Bearing period writes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '63636363-6363-4363-8363-636363636363',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(periodRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  const createBody = { name: 'Q1', period_type: 'quarter', starts_at: '2027-01-01', ends_at: '2027-03-31' };

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot create or complete a period`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/periods', payload: createBody });
      expect(create.statusCode).toBe(403);
      const complete = await app.inject({ method: 'POST', url: `/periods/${PERIOD}/complete` });
      expect(complete.statusCode).toBe(403);
      expect(svc.createPeriod).not.toHaveBeenCalled();
      expect(svc.completePeriod).not.toHaveBeenCalled();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can create and complete a period`, async () => {
      currentRole = role;
      const create = await app.inject({ method: 'POST', url: '/periods', payload: createBody });
      expect(create.statusCode).toBe(201);
      const complete = await app.inject({ method: 'POST', url: `/periods/${PERIOD}/complete` });
      expect(complete.statusCode).toBe(200);
    });
  }
});
