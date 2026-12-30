import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Viewers and guests are read-only in Bill. Members build the books
// (clients, rates, payments). Org settings, whose payment instructions and
// tax id are printed on every invoice, and deleting a recorded payment,
// which changes an invoice's paid status, are admin/owner steps. The routes
// check the org role themselves; the permissions plugin here runs in 'warn'
// mode with a resolver answering 'deny', which never blocks on its own.

const ORG = '31313131-3131-4313-8313-313131313131';
const CALLER = '32323232-3232-4323-8323-323232323232';
const ID = '33333333-3333-4333-8333-333333333333';

const { svc } = vi.hoisted(() => ({
  svc: {
    updateSettings: vi.fn(async () => ({ id: 's' })),
    recordPayment: vi.fn(async () => ({ id: 'p', amount: 100 })),
    deletePayment: vi.fn(async () => undefined),
    createRate: vi.fn(async () => ({ id: 'r' })),
    updateRate: vi.fn(async () => ({ id: 'r' })),
    deleteRate: vi.fn(async () => undefined),
    createClient: vi.fn(async () => ({ id: 'c' })),
    updateClient: vi.fn(async () => ({ id: 'c' })),
    deleteClient: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/services/settings.service.js', () => ({
  getSettings: vi.fn(),
  updateSettings: svc.updateSettings,
}));
vi.mock('../src/services/payment.service.js', () => ({
  recordPayment: svc.recordPayment,
  deletePayment: svc.deletePayment,
}));
vi.mock('../src/services/rate.service.js', () => ({
  listRates: vi.fn(),
  resolveRate: vi.fn(),
  createRate: svc.createRate,
  updateRate: svc.updateRate,
  deleteRate: svc.deleteRate,
}));
vi.mock('../src/services/client.service.js', () => ({
  listClients: vi.fn(),
  getClient: vi.fn(),
  createClient: svc.createClient,
  updateClient: svc.updateClient,
  deleteClient: svc.deleteClient,
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildInvoiceUrl: vi.fn(() => ''),
  buildInvoicePdfUrl: vi.fn(() => ''),
  buildPaymentUrl: vi.fn(() => ''),
  loadActor: vi.fn(async () => ({ id: CALLER, name: 'Caller', email: 'caller@example.com' })),
  loadCustomer: vi.fn(async () => ({ id: 'c', name: 'Client', email: null, company_id: null })),
  loadInvoiceById: vi.fn(async () => null),
  loadOrg: vi.fn(async () => ({ id: ORG, name: 'Org', slug: 'org' })),
}));

import settingsRoutes from '../src/routes/settings.routes.js';
import paymentRoutes from '../src/routes/payments.routes.js';
import rateRoutes from '../src/routes/rates.routes.js';
import clientRoutes from '../src/routes/clients.routes.js';

let currentRole = 'viewer';

type Step = {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  body?: Record<string, unknown>;
  fn: ReturnType<typeof vi.fn>;
  minRole: 'member' | 'admin';
};

const steps: Step[] = [
  { method: 'PUT', url: '/settings', body: { default_payment_instructions: 'Pay to 123' }, fn: svc.updateSettings, minRole: 'admin' },
  { method: 'DELETE', url: `/payments/${ID}`, fn: svc.deletePayment, minRole: 'admin' },
  { method: 'POST', url: `/invoices/${ID}/payments`, body: { amount: 100 }, fn: svc.recordPayment, minRole: 'member' },
  { method: 'POST', url: '/rates', body: { rate_amount: 10000 }, fn: svc.createRate, minRole: 'member' },
  { method: 'PATCH', url: `/rates/${ID}`, body: { rate_amount: 12000 }, fn: svc.updateRate, minRole: 'member' },
  { method: 'DELETE', url: `/rates/${ID}`, fn: svc.deleteRate, minRole: 'member' },
  { method: 'POST', url: '/clients', body: { name: 'Acme' }, fn: svc.createClient, minRole: 'member' },
  { method: 'PATCH', url: `/clients/${ID}`, body: { name: 'Acme 2' }, fn: svc.updateClient, minRole: 'member' },
  { method: 'DELETE', url: `/clients/${ID}`, fn: svc.deleteClient, minRole: 'member' },
];

const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'];

describe('Bill write routes check the org role', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { decision: 'deny' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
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
      mode: 'warn',
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      getCaller: (r) => ({
        user_id: (r as unknown as { user: { id: string } }).user?.id ?? null,
        org_id: ORG,
      }),
    });
    await app.register(settingsRoutes);
    await app.register(paymentRoutes);
    await app.register(rateRoutes);
    await app.register(clientRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const step of steps) {
    const label = `${step.method} ${step.url.replace(ID, ':id')}`;
    for (const role of RANK) {
      const allowed = RANK.indexOf(role) >= RANK.indexOf(step.minRole);
      it(`${label} by an org ${role} is ${allowed ? 'allowed' : 'refused'}`, async () => {
        currentRole = role;
        const res = await app.inject({
          method: step.method,
          url: step.url,
          ...(step.body ? { payload: step.body } : {}),
        });
        if (allowed) {
          expect(res.statusCode).toBeLessThan(300);
          expect(step.fn).toHaveBeenCalledTimes(1);
        } else {
          expect(res.statusCode).toBe(403);
          expect(step.fn).not.toHaveBeenCalled();
        }
      });
    }
  }
});
