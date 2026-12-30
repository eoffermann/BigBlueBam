import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Approving, rejecting and reimbursing an expense, and finalizing, sending,
// voiding or deleting an invoice, are admin/owner steps (docs/apps/bill/help.md).
// The routes check the org role themselves, so the rule holds whatever
// BBB_PERMISSIONS_ENFORCE is set to. Here the permissions plugin runs in
// 'warn' mode with a resolver that answers 'deny', which never blocks on its
// own.

const ORG = '12121212-1212-4121-8121-121212121212';
const CALLER = '13131313-1313-4131-8131-131313131313';
const EXPENSE = '14141414-1414-4141-8141-141414141414';
const INVOICE = '15151515-1515-4151-8151-151515151515';

const { approveExpense, rejectExpense, reimburseExpense, createExpense, deleteExpense, invoiceSvc } = vi.hoisted(() => ({
  createExpense: vi.fn(async () => ({ id: 'e', status: 'pending' })),
  deleteExpense: vi.fn(async () => undefined),
  approveExpense: vi.fn(async (id: string, orgId: string, userId: string) => ({
    id,
    organization_id: orgId,
    status: 'approved',
    approved_by: userId,
  })),
  rejectExpense: vi.fn(async (id: string) => ({ id, status: 'rejected' })),
  reimburseExpense: vi.fn(async (id: string) => ({ id, status: 'reimbursed' })),
  invoiceSvc: {
    finalizeInvoice: vi.fn(async (id: string) => ({ id, status: 'sent' })),
    sendInvoice: vi.fn(async (id: string) => ({ id, status: 'sent' })),
    voidInvoice: vi.fn(async (id: string) => ({ id, status: 'void' })),
    deleteInvoice: vi.fn(async () => undefined),
    updateInvoice: vi.fn(async (id: string) => ({ id, status: 'draft' })),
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
vi.mock('../src/services/expense.service.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, approveExpense, rejectExpense, reimburseExpense, createExpense, deleteExpense };
});
vi.mock('../src/services/receipt.service.js', () => ({}));
vi.mock('../src/services/invoice.service.js', () => invoiceSvc);
vi.mock('../src/services/line-item.service.js', () => ({}));
vi.mock('../src/services/pdf.service.js', () => ({}));
vi.mock('../src/services/worker-job.service.js', () => ({
  enqueueWorkerJob: vi.fn(async () => null),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildInvoiceUrl: vi.fn(() => ''),
  buildInvoicePdfUrl: vi.fn(() => ''),
  countLineItems: vi.fn(async () => 0),
  loadActor: vi.fn(async () => ({ id: CALLER, name: 'Caller', email: 'caller@example.com' })),
  loadCustomer: vi.fn(async () => ({ name: 'Client', email: null, company_id: null })),
  loadOrg: vi.fn(async () => ({ id: ORG, name: 'Org', slug: 'org' })),
}));

import expenseRoutes from '../src/routes/expenses.routes.js';
import invoiceRoutes from '../src/routes/invoices.routes.js';

let currentRole = 'viewer';

describe('Bill sign-off steps check the org role', () => {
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
    await app.register(expenseRoutes);
    await app.register(invoiceRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const expenseSteps = [
    { path: 'approve', svc: approveExpense },
    { path: 'reject', svc: rejectExpense },
    { path: 'reimburse', svc: reimburseExpense },
  ];
  const invoiceSteps: Array<{ method: 'POST' | 'DELETE'; url: string; svc: ReturnType<typeof vi.fn> }> = [
    { method: 'POST', url: `/invoices/${INVOICE}/finalize`, svc: invoiceSvc.finalizeInvoice },
    { method: 'POST', url: `/invoices/${INVOICE}/send`, svc: invoiceSvc.sendInvoice },
    { method: 'POST', url: `/invoices/${INVOICE}/void`, svc: invoiceSvc.voidInvoice },
    { method: 'DELETE', url: `/invoices/${INVOICE}`, svc: invoiceSvc.deleteInvoice },
  ];

  for (const role of ['viewer', 'guest', 'member']) {
    for (const step of expenseSteps) {
      it(`POST /expenses/:id/${step.path} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: 'POST', url: `/expenses/${EXPENSE}/${step.path}` });
        expect(res.statusCode).toBe(403);
        expect(step.svc).not.toHaveBeenCalled();
      });
    }
    for (const step of invoiceSteps) {
      it(`${step.method} ${step.url.replace(INVOICE, ':id')} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url });
        expect(res.statusCode).toBe(403);
        expect(step.svc).not.toHaveBeenCalled();
      });
    }
  }

  // Drafting work (logging an expense, editing a draft invoice) is for
  // members and up; viewers and guests are read-only in Bill.
  const draftSteps: Array<{
    method: 'POST' | 'PATCH' | 'DELETE';
    url: string;
    body?: Record<string, unknown>;
    svc: ReturnType<typeof vi.fn>;
  }> = [
    { method: 'POST', url: '/expenses', body: { description: 'Taxi', amount: 2500 }, svc: createExpense },
    { method: 'DELETE', url: `/expenses/${EXPENSE}`, svc: deleteExpense },
    { method: 'PATCH', url: `/invoices/${INVOICE}`, body: { notes: 'Thanks' }, svc: invoiceSvc.updateInvoice },
  ];
  for (const step of draftSteps) {
    const label = `${step.method} ${step.url.replace(EXPENSE, ':id').replace(INVOICE, ':id')}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
        expect(res.statusCode).toBe(403);
        expect(step.svc).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.svc).toHaveBeenCalledTimes(1);
    });
  }

  for (const role of ['admin', 'owner']) {
    for (const step of expenseSteps) {
      it(`POST /expenses/:id/${step.path} by an org ${role} goes through`, async () => {
        currentRole = role;
        const res = await app.inject({ method: 'POST', url: `/expenses/${EXPENSE}/${step.path}` });
        expect(res.statusCode).toBe(200);
        expect(step.svc).toHaveBeenCalledTimes(1);
      });
    }
    for (const step of invoiceSteps) {
      it(`${step.method} ${step.url.replace(INVOICE, ':id')} by an org ${role} goes through`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url });
        expect(res.statusCode).toBe(200);
        expect(step.svc).toHaveBeenCalledTimes(1);
      });
    }
  }
});
