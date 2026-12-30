import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Viewers and guests are read-only in Bond: they cannot create, change,
// delete, restore or merge deals, contacts or companies. Members can. The
// routes check the org role themselves, next to requireCan (a no-op here,
// as in 'warn' mode).

const ORG = '61616161-6161-4161-8161-616161616161';
const ID = '62626262-6262-4262-8262-626262626262';

const svc = vi.hoisted(() => ({
  deal: {
    getDeal: vi.fn(async () => ({ id: 'd', pipeline_id: 'p' })),
    deleteDeal: vi.fn(async () => undefined),
    restoreDeal: vi.fn(async () => ({ id: 'd', pipeline_id: 'p' })),
    // The member owns the record (own-only checks pass).
    assertDealOwnedBy: vi.fn(async () => undefined),
  },
  contact: {
    deleteContact: vi.fn(async () => undefined),
    restoreContact: vi.fn(async () => ({ id: 'c' })),
    assertContactOwnedBy: vi.fn(async () => undefined),
  },
  company: {
    deleteCompany: vi.fn(async () => undefined),
    restoreCompany: vi.fn(async () => ({ id: 'co' })),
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
vi.mock('../src/services/deal.service.js', () => svc.deal);
vi.mock('../src/services/contact.service.js', () => svc.contact);
vi.mock('../src/services/contact-upsert.service.js', () => ({}));
vi.mock('../src/services/company.service.js', () => svc.company);
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToPipeline: vi.fn(async () => undefined) }));

import dealRoutes from '../src/routes/deals.routes.js';
import contactRoutes from '../src/routes/contacts.routes.js';
import companyRoutes from '../src/routes/companies.routes.js';

let currentRole = 'viewer';

describe('Bond record writes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorate('redis', null);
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
    await app.register(dealRoutes);
    await app.register(contactRoutes);
    await app.register(companyRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  const steps: Array<{ method: 'POST' | 'DELETE'; url: string; fn: ReturnType<typeof vi.fn> }> = [
    { method: 'DELETE', url: `/deals/${ID}`, fn: svc.deal.deleteDeal },
    { method: 'POST', url: `/deals/${ID}/restore`, fn: svc.deal.restoreDeal },
    { method: 'DELETE', url: `/contacts/${ID}`, fn: svc.contact.deleteContact },
    { method: 'POST', url: `/contacts/${ID}/restore`, fn: svc.contact.restoreContact },
    { method: 'DELETE', url: `/companies/${ID}`, fn: svc.company.deleteCompany },
    { method: 'POST', url: `/companies/${ID}/restore`, fn: svc.company.restoreCompany },
  ];

  for (const step of steps) {
    const label = `${step.method} ${step.url.replace(ID, ':id')}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url });
        expect(res.statusCode).toBe(403);
        expect(step.fn).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.fn).toHaveBeenCalledTimes(1);
    });
  }
});
