import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// GET /invoices accepts ?bond_deal_id= and lists only the caller org's
// invoices linked to that Bond deal. Bond's deal "Related" panel reads
// linked invoices through this route with the caller's own credentials.

const ORG = '51515151-5151-4515-8515-515151515151';
const CALLER = '52525252-5252-4525-8525-525252525252';
const DEAL = '53535353-5353-4535-8535-535353535353';

const svc = vi.hoisted(() => ({
  listInvoices: vi.fn(async () => ({ data: [] })),
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', BBB_API_INTERNAL_URL: 'http://api:4000' },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/invoice.service.js', () => ({ listInvoices: svc.listInvoices }));
vi.mock('../src/services/line-item.service.js', () => ({}));
vi.mock('../src/services/pdf.service.js', () => ({}));
vi.mock('../src/services/worker-job.service.js', () => ({}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildInvoiceUrl: vi.fn(() => ''),
  buildInvoicePdfUrl: vi.fn(() => ''),
  countLineItems: vi.fn(async () => 0),
  loadActor: vi.fn(async () => null),
  loadCustomer: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));

import invoiceRoutes from '../src/routes/invoices.routes.js';

describe('GET /invoices filters by Bond deal', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: 'viewer',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(invoiceRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => svc.listInvoices.mockClear());

  it('passes bond_deal_id to the list, scoped to the caller org', async () => {
    const res = await app.inject({ method: 'GET', url: `/invoices?bond_deal_id=${DEAL}` });
    expect(res.statusCode).toBe(200);
    expect(svc.listInvoices).toHaveBeenCalledTimes(1);
    expect(svc.listInvoices.mock.calls[0]![0]).toMatchObject({ organization_id: ORG, bond_deal_id: DEAL });
  });

  it('lists without a deal filter when none is given', async () => {
    await app.inject({ method: 'GET', url: '/invoices' });
    expect((svc.listInvoices.mock.calls[0]![0] as { bond_deal_id?: string }).bond_deal_id).toBeUndefined();
  });
});
