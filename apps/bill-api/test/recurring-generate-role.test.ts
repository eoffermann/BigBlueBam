import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// An auto-finalizing schedule finalizes (numbers and marks sent) every
// invoice it generates, and finalizing is an admin/owner step. So running
// such a schedule now, or resuming it so the worker runs it, needs an org
// admin or owner. Members keep both actions on draft-only schedules.
// Viewers and guests are read-only in Bill.
//
// The real recurring service runs against a mocked db, so the rule is
// checked where the invoice is written, not only in the route.

const ORG = '21212121-2121-4212-8212-212121212121';
const CALLER = '22222222-2222-4222-8222-222222222222';
const SCHEDULE = '23232323-2323-4232-8232-232323232323';
const CLIENT = '24242424-2424-4242-8242-242424242424';
const INVOICE = '25252525-2525-4252-8252-252525252525';

const { mockSelect, mockInsert, mockUpdate, reserveInvoiceNumber } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  reserveInvoiceNumber: vi.fn(async () => ({ invoice_number: 'INV-0042' })),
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
vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, delete: vi.fn() },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/sequence.service.js', () => ({ reserveInvoiceNumber }));
vi.mock('../src/services/invoice.service.js', () => ({
  recalculateInvoiceTotals: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildInvoiceUrl: vi.fn(() => ''),
  loadActor: vi.fn(async () => ({ id: CALLER, name: 'Caller', email: 'caller@example.com' })),
  loadCustomer: vi.fn(async () => ({ name: 'Client', email: null })),
  loadOrg: vi.fn(async () => ({ id: ORG, name: 'Org', slug: 'org' })),
}));

import {
  billRecurringInvoices,
  billRecurringLineItems,
  billClients,
  billSettings,
} from '../src/db/schema/index.js';
import recurringRoutes from '../src/routes/recurring-invoices.routes.js';

let currentRole = 'member';
let autoFinalize = false;

function scheduleRow() {
  return {
    id: SCHEDULE,
    organization_id: ORG,
    client_id: CLIENT,
    project_id: null,
    name: 'Monthly retainer',
    status: 'paused',
    auto_finalize: autoFinalize,
    cadence: 'monthly',
    next_run_at: new Date('2026-12-01T00:00:00.000Z'),
    payment_terms_days: 30,
    invoices_generated: 0,
    currency: 'USD',
    tax_rate: '0',
    discount_amount: 0,
  };
}

// A chain whose result depends on the table passed to from().
function selectChain() {
  let table: unknown = null;
  const resultFor = () => {
    if (table === billRecurringInvoices) return [scheduleRow()];
    if (table === billRecurringLineItems) return [];
    if (table === billClients) return [{ id: CLIENT, name: 'Client', organization_id: ORG }];
    if (table === billSettings) return [];
    return [];
  };
  const obj: any = {};
  obj.from = vi.fn((t: unknown) => {
    table = t;
    return obj;
  });
  for (const m of ['where', 'orderBy', 'innerJoin', 'leftJoin']) obj[m] = vi.fn(() => obj);
  obj.limit = vi.fn(async () => resultFor());
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(resultFor()).then(resolve as any, reject as any);
  return obj;
}

function writeChain(result: unknown[]) {
  const obj: any = {};
  for (const m of ['values', 'set', 'where']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => result);
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  return obj;
}

describe('running or resuming a recurring schedule', () => {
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
    app.decorate('redis', null);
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
    await app.register(recurringRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockImplementation(() => selectChain());
    mockInsert.mockImplementation(() => writeChain([{ id: INVOICE }]));
    mockUpdate.mockImplementation(() => writeChain([{ ...scheduleRow(), status: 'active' }]));
  });

  const generate = () =>
    app.inject({ method: 'POST', url: `/recurring-invoices/${SCHEDULE}/generate-now` });
  const resume = () =>
    app.inject({ method: 'POST', url: `/recurring-invoices/${SCHEDULE}/resume` });

  it('a member cannot run an auto-finalizing schedule now, and no invoice is written', async () => {
    currentRole = 'member';
    autoFinalize = true;
    const res = await generate();
    expect(res.statusCode).toBe(403);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(reserveInvoiceNumber).not.toHaveBeenCalled();
  });

  it('a member cannot resume an auto-finalizing schedule', async () => {
    currentRole = 'member';
    autoFinalize = true;
    const res = await resume();
    expect(res.statusCode).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('a member can run a draft-only schedule now, and gets a draft', async () => {
    currentRole = 'member';
    autoFinalize = false;
    const res = await generate();
    expect(res.statusCode).toBe(201);
    expect(res.json().data.status).toBe('draft');
    expect(reserveInvoiceNumber).not.toHaveBeenCalled();
  });

  it('a member can resume a draft-only schedule', async () => {
    currentRole = 'member';
    autoFinalize = false;
    const res = await resume();
    expect(res.statusCode).toBe(200);
    expect(mockUpdate).toHaveBeenCalled();
  });

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can run an auto-finalizing schedule now`, async () => {
      currentRole = role;
      autoFinalize = true;
      const res = await generate();
      expect(res.statusCode).toBe(201);
      expect(res.json().data.status).toBe('sent');
      expect(reserveInvoiceNumber).toHaveBeenCalledTimes(1);
    });

    it(`an org ${role} can resume an auto-finalizing schedule`, async () => {
      currentRole = role;
      autoFinalize = true;
      const res = await resume();
      expect(res.statusCode).toBe(200);
    });
  }

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} cannot run or resume even a draft-only schedule`, async () => {
      currentRole = role;
      autoFinalize = false;
      expect((await generate()).statusCode).toBe(403);
      expect((await resume()).statusCode).toBe(403);
      expect(mockInsert).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  }
});

describe('generateInvoiceFromSchedule and resumeRecurring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockImplementation(() => selectChain());
    mockInsert.mockImplementation(() => writeChain([{ id: INVOICE }]));
    mockUpdate.mockImplementation(() => writeChain([{ ...scheduleRow(), status: 'active' }]));
  });

  it('refuses to finalize for a caller who may not finalize', async () => {
    autoFinalize = true;
    const svc = await import('../src/services/recurring-invoice.service.js');
    await expect(
      svc.generateInvoiceFromSchedule(SCHEDULE, ORG, CALLER, null, { canFinalize: false }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      svc.resumeRecurring(SCHEDULE, ORG, { canFinalize: false }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
