import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Bill read routes enforce the read permission the catalog defines for
// them, so the built-in role defaults decide who reads invoices, clients,
// expenses, rates, PDFs, recurring schedules and reports (Owner, Admin,
// Member, Viewer; not Guest), and who reads the org's billing settings
// (Owner and Admin only).
//
// Each case runs with the permissions plugin in 'on' mode and in 'warn'
// mode. In 'on' the mocked resolver answers from the role defaults the
// grant migrations seed for each id, so a route that asks the wrong id, or
// none, fails. In 'warn' requireCan never refuses, so the same results
// hold only because each read also carries an org-role gate.

const ORG = '41414141-4141-4414-8414-414141414141';
const CALLER = '42424242-4242-4424-8424-424242424242';
const ID = '43434343-4343-4434-8434-434343434343';

const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof RANK)[number];
const MODES = ['on', 'warn'] as const;

// Lowest built-in role granted each id (from the grant migrations).
const DEFAULTS: Record<string, Role> = {
  'bill.invoice.list': 'viewer',
  'bill.invoice.get': 'viewer',
  'bill.invoice_job.get': 'viewer',
  'bill.invoice_pdf.get': 'viewer',
  'bill.client.list': 'viewer',
  'bill.client.get': 'viewer',
  'bill.expense.list': 'viewer',
  'bill.rate.list': 'viewer',
  'bill.rate_resolve.list': 'viewer',
  'bill.recurring_invoice.list': 'viewer',
  'bill.recurring_invoice.get': 'viewer',
  'bill.report_revenue.list': 'viewer',
  'bill.report_outstanding.list': 'viewer',
  'bill.report_profitability.list': 'viewer',
  'bill.report_overdue.list': 'viewer',
  'bill.setting.list': 'admin',
};

const { svc } = vi.hoisted(() => ({
  svc: {
    listInvoices: vi.fn(async () => ({ data: [{ id: 'inv' }] })),
    getInvoice: vi.fn(async () => ({ id: 'inv', invoice_number: 'INV-1' })),
    latestJobForInvoice: vi.fn(async () => null),
    generateInvoicePdf: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
    listClients: vi.fn(async () => ({ data: [{ id: 'c' }] })),
    getClient: vi.fn(async () => ({ id: 'c' })),
    listExpenses: vi.fn(async () => ({ data: [{ id: 'e' }] })),
    listRates: vi.fn(async () => ({ data: [{ id: 'r' }] })),
    resolveRate: vi.fn(async () => ({ data: null })),
    listRecurring: vi.fn(async () => ({ data: [] })),
    getRecurring: vi.fn(async () => ({ id: 'ri' })),
    getRevenueSummary: vi.fn(async () => ({ data: [] })),
    getOutstanding: vi.fn(async () => ({ data: [] })),
    getProfitability: vi.fn(async () => ({ data: [] })),
    getOverdue: vi.fn(async () => ({ data: [] })),
    getSettings: vi.fn(async () => ({ id: 's', default_payment_instructions: 'Pay to 123' })),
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
    BBB_PERMISSIONS_ENFORCE: 'on',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/services/invoice.service.js', () => ({
  listInvoices: svc.listInvoices,
  getInvoice: svc.getInvoice,
}));
vi.mock('../src/services/line-item.service.js', () => ({}));
vi.mock('../src/services/pdf.service.js', () => ({ generateInvoicePdf: svc.generateInvoicePdf }));
vi.mock('../src/services/worker-job.service.js', () => ({ latestJobForInvoice: svc.latestJobForInvoice }));
vi.mock('../src/services/client.service.js', () => ({
  listClients: svc.listClients,
  getClient: svc.getClient,
}));
vi.mock('../src/services/expense.service.js', () => ({ listExpenses: svc.listExpenses }));
vi.mock('../src/services/receipt.service.js', () => ({}));
vi.mock('../src/services/rate.service.js', () => ({
  listRates: svc.listRates,
  resolveRate: svc.resolveRate,
}));
vi.mock('../src/services/recurring-invoice.service.js', () => ({
  listRecurring: svc.listRecurring,
  getRecurring: svc.getRecurring,
}));
vi.mock('../src/services/report.service.js', () => ({
  getRevenueSummary: svc.getRevenueSummary,
  getOutstanding: svc.getOutstanding,
  getProfitability: svc.getProfitability,
  getOverdue: svc.getOverdue,
}));
vi.mock('../src/services/settings.service.js', () => ({
  getSettings: svc.getSettings,
  updateSettings: vi.fn(),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildInvoiceUrl: vi.fn(() => ''),
  buildInvoicePdfUrl: vi.fn(() => ''),
  buildPaymentUrl: vi.fn(() => ''),
  countLineItems: vi.fn(async () => 0),
  loadActor: vi.fn(async () => null),
  loadCustomer: vi.fn(async () => null),
  loadInvoiceById: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));

import invoiceRoutes from '../src/routes/invoices.routes.js';
import clientRoutes from '../src/routes/clients.routes.js';
import expenseRoutes from '../src/routes/expenses.routes.js';
import rateRoutes from '../src/routes/rates.routes.js';
import recurringInvoiceRoutes from '../src/routes/recurring-invoices.routes.js';
import reportRoutes from '../src/routes/reports.routes.js';
import settingsRoutes from '../src/routes/settings.routes.js';

let currentRole: Role = 'viewer';
const asked: string[] = [];

type Step = { url: string; permission: string; fn: ReturnType<typeof vi.fn> };

const steps: Step[] = [
  { url: '/invoices', permission: 'bill.invoice.list', fn: svc.listInvoices },
  { url: `/invoices/${ID}`, permission: 'bill.invoice.get', fn: svc.getInvoice },
  { url: `/invoices/${ID}/jobs`, permission: 'bill.invoice_job.get', fn: svc.latestJobForInvoice },
  { url: `/invoices/${ID}/pdf`, permission: 'bill.invoice_pdf.get', fn: svc.generateInvoicePdf },
  { url: '/clients', permission: 'bill.client.list', fn: svc.listClients },
  { url: `/clients/${ID}`, permission: 'bill.client.get', fn: svc.getClient },
  { url: '/expenses', permission: 'bill.expense.list', fn: svc.listExpenses },
  { url: '/rates', permission: 'bill.rate.list', fn: svc.listRates },
  { url: '/rates/resolve', permission: 'bill.rate_resolve.list', fn: svc.resolveRate },
  { url: '/recurring-invoices', permission: 'bill.recurring_invoice.list', fn: svc.listRecurring },
  { url: `/recurring-invoices/${ID}`, permission: 'bill.recurring_invoice.get', fn: svc.getRecurring },
  { url: '/reports/revenue', permission: 'bill.report_revenue.list', fn: svc.getRevenueSummary },
  { url: '/reports/outstanding', permission: 'bill.report_outstanding.list', fn: svc.getOutstanding },
  { url: '/reports/profitability', permission: 'bill.report_profitability.list', fn: svc.getProfitability },
  { url: '/reports/overdue', permission: 'bill.report_overdue.list', fn: svc.getOverdue },
  { url: '/settings', permission: 'bill.setting.list', fn: svc.getSettings },
];

const realFetch = globalThis.fetch;

function resolverFetch() {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id?: string };
    const id = body.permission_id ?? '';
    asked.push(id);
    const min = DEFAULTS[id];
    const allow = min !== undefined && RANK.indexOf(currentRole) >= RANK.indexOf(min);
    return new Response(JSON.stringify({ data: { decision: allow ? 'allow' : 'deny' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

for (const mode of MODES) {
  describe(`Bill read routes enforce the read permission (${mode} mode)`, () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      globalThis.fetch = resolverFetch();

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
        mode,
        apiInternalUrl: 'http://api:4000',
        internalSecret: 'x'.repeat(32),
        selfCheck: false,
        getCaller: (r) => ({
          user_id: (r as unknown as { user: { id: string } }).user?.id ?? null,
          org_id: ORG,
        }),
      });
      await app.register(invoiceRoutes);
      await app.register(clientRoutes);
      await app.register(expenseRoutes);
      await app.register(rateRoutes);
      await app.register(recurringInvoiceRoutes);
      await app.register(reportRoutes);
      await app.register(settingsRoutes);
      await app.ready();
    });
    afterAll(async () => {
      globalThis.fetch = realFetch;
      await app.close();
    });
    beforeEach(() => {
      vi.clearAllMocks();
      asked.length = 0;
    });

    for (const step of steps) {
      const label = `GET ${step.url.replace(ID, ':id')}`;
      const min = DEFAULTS[step.permission]!;
      for (const role of RANK) {
        const allowed = RANK.indexOf(role) >= RANK.indexOf(min);
        it(`${label} by an org ${role} is ${allowed ? 'allowed' : 'refused'}`, async () => {
          currentRole = role;
          const res = await app.inject({ method: 'GET', url: step.url });
          if (allowed) {
            expect(asked).toContain(step.permission);
            expect(res.statusCode).toBe(200);
            expect(step.fn).toHaveBeenCalled();
          } else {
            expect(res.statusCode).toBe(403);
            expect(step.fn).not.toHaveBeenCalled();
          }
        });
      }
    }
  });
}
