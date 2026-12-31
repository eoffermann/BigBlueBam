import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// Events whose subject the app keeps private reach only automations whose
// owner (and run-as user) may read that subject:
//   - book booking.created: the booking is a Book event on the booking-page
//     owner's calendar, so a colleague's automation gets no execution and
//     no payload (visitor name and email, host email), while the owner's
//     automation runs;
//   - helpdesk user.upserted: a customer account, for helpdesk agents only;
//   - bench report.delivered: the report's dashboard, so a Private
//     dashboard's report reaches only users who may read the dashboard.
// The preflight stub stands in for the api's can_access rules.

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4006,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    MCP_INTERNAL_URL: 'http://mcp-server:3001',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
    COOKIE_SECURE: false,
  },
}));

const { dbState, mockDb } = vi.hoisted(() => {
  const dbState = {
    selectResults: [] as unknown[][],
    inserted: [] as Array<Record<string, unknown>>,
  };
  function chain(result: unknown[]) {
    const c: any = {};
    for (const m of ['from', 'where', 'orderBy', 'leftJoin', 'innerJoin', 'limit', 'set']) {
      c[m] = vi.fn(() => c);
    }
    c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return c;
  }
  const mockDb = {
    select: vi.fn(() => chain(dbState.selectResults.shift() ?? [])),
    insert: vi.fn(() => ({
      values: vi.fn((v: Record<string, unknown>) => {
        dbState.inserted.push(v);
        const r: any = Promise.resolve([]);
        r.returning = vi.fn(async () => [{ id: `exec-${dbState.inserted.length}` }]);
        return r;
      }),
    })),
    update: vi.fn(() => chain([])),
    delete: vi.fn(() => chain([])),
    execute: vi.fn(),
  };
  return { dbState, mockDb };
});

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));

const { queueAdd } = vi.hoisted(() => ({ queueAdd: vi.fn(async () => ({ id: 'job-1' })) }));
vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAdd;
    async close() {}
  },
}));

vi.mock('../src/services/catalog-drift-detector.js', () => ({
  detectCatalogDrift: vi.fn(async () => undefined),
}));

const ORG = '00000000-0000-4000-8000-000000000001';
const PAGE_OWNER = '00000000-0000-4000-8000-0000000000a1';
const COLLEAGUE = '00000000-0000-4000-8000-0000000000a2';
const AGENT = '00000000-0000-4000-8000-0000000000a3';
const BOOKING = '00000000-0000-4000-8000-0000000000b1';
const PAGE = '00000000-0000-4000-8000-0000000000b2';
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';
const DASHBOARD = '00000000-0000-4000-8000-0000000000d1';
const REPORT = '00000000-0000-4000-8000-0000000000d2';

const VISITOR_EMAIL = 'visitor@example.test';
const HOST_EMAIL = 'page-owner@example.test';
const CUSTOMER_EMAIL = 'customer@example.test';

/** The api's can_access, for the subjects these events name. */
function preflight(rule: (userId: string, type: string, id: string) => boolean) {
  const asked: Array<{ asker: string; type: string; id: string }> = [];
  const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    asked.push({ asker: body.asker_user_id, type: body.entity_type, id: body.entity_id });
    const allowed = body.entity_type === 'org' ? true : rule(body.asker_user_id, body.entity_type, body.entity_id);
    return new Response(JSON.stringify({ allowed }), { status: 200 });
  });
  return { fetchImpl, asked };
}

function automationRow(overrides: Record<string, unknown>) {
  return {
    automation: {
      id: 'auto-x',
      org_id: ORG,
      project_id: null,
      name: 'rule',
      enabled: true,
      trigger_source: 'book',
      trigger_event: 'booking.created',
      trigger_filter: null,
      max_executions_per_hour: 100,
      cooldown_seconds: 0,
      max_chain_depth: 5,
      template_strict: false,
      created_by: PAGE_OWNER,
      actions_updated_by: null,
      ...overrides,
    },
  };
}

async function buildIngestApp() {
  const app = Fastify();
  app.decorate('redis', {
    exists: vi.fn(async () => 0),
    incr: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    set: vi.fn(async () => 'OK'),
  } as any);
  const { default: routes } = await import('../src/routes/event-ingestion.routes.js');
  await app.register(routes, { prefix: '/v1' });
  await app.ready();
  return app;
}

async function ingest(app: Awaited<ReturnType<typeof buildIngestApp>>, source: string, eventType: string, payload: unknown) {
  return app.inject({
    method: 'POST',
    url: '/v1/events/ingest',
    headers: { 'x-internal-secret': 's'.repeat(32) },
    payload: { event_type: eventType, source, org_id: ORG, payload },
  });
}

function executions() {
  return dbState.inserted.filter((v) => 'automation_id' in v);
}

// The payload book-api's public booking route publishes (enrichBooking).
const bookingPayload = {
  booking: {
    id: BOOKING,
    event_id: BOOKING,
    booking_page_id: PAGE,
    title: 'Intro call with Visitor Name',
    guest_name: 'Visitor Name',
    guest_email: VISITOR_EMAIL,
    host_id: PAGE_OWNER,
    host_name: 'Page Owner',
    host_email: HOST_EMAIL,
  },
  booking_page: { id: PAGE, name: 'Intro call', slug: 'intro' },
  org: { id: ORG },
};

describe('private subjects at ingest', () => {
  beforeEach(() => {
    vi.resetModules();
    dbState.selectResults = [];
    dbState.inserted = [];
    queueAdd.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives a colleague's automation on booking.created no execution and no payload, and runs the page owner's", async () => {
    // book.event: the booking is on the page owner's personal calendar.
    const { fetchImpl, asked } = preflight((u, type, id) => type === 'book.event' && id === BOOKING && u === PAGE_OWNER);
    vi.stubGlobal('fetch', fetchImpl);
    dbState.selectResults = [
      [], // agent runners
      [
        automationRow({ id: 'auto-colleague', created_by: COLLEAGUE }),
        automationRow({ id: 'auto-owner', created_by: PAGE_OWNER }),
      ],
      [], // the owner's automation's conditions
    ];
    const app = await buildIngestApp();
    const res = await ingest(app, 'book', 'booking.created', bookingPayload);
    expect(res.statusCode).toBe(200);

    const rows = executions();
    expect(rows.map((v) => v.automation_id)).toEqual(['auto-owner']);
    expect(JSON.stringify(rows[0])).toContain(VISITOR_EMAIL);
    // Nothing recorded for the colleague: no row names their automation.
    expect(JSON.stringify(dbState.inserted)).not.toContain('auto-colleague');
    expect(res.json().data.matched).toBe(1);
    // The booking itself was what the preflight was asked about.
    expect(asked).toContainEqual({ asker: COLLEAGUE, type: 'book.event', id: BOOKING });
    await app.close();
  });

  it('refuses helpdesk user.upserted to automations of users who are not helpdesk agents', async () => {
    const { fetchImpl } = preflight((u, type) => type === 'helpdesk.user' && u === AGENT);
    vi.stubGlobal('fetch', fetchImpl);
    dbState.selectResults = [
      [],
      [
        automationRow({ id: 'auto-member', created_by: COLLEAGUE, trigger_source: 'helpdesk', trigger_event: 'user.upserted' }),
        automationRow({ id: 'auto-agent', created_by: AGENT, trigger_source: 'helpdesk', trigger_event: 'user.upserted' }),
      ],
      [],
    ];
    const app = await buildIngestApp();
    await ingest(app, 'helpdesk', 'user.upserted', {
      helpdesk_user: { id: CUSTOMER, email: CUSTOMER_EMAIL, org_id: ORG, display_name: 'Customer' },
      created: true,
      org: { id: ORG },
    });
    const rows = executions();
    expect(rows.map((v) => v.automation_id)).toEqual(['auto-agent']);
    expect(JSON.stringify(dbState.inserted)).not.toContain('auto-member');
    await app.close();
  });

  it('refuses report.delivered for a Private dashboard to automations of users who cannot read it', async () => {
    const { fetchImpl } = preflight((u, type, id) => type === 'bench.dashboard' && id === DASHBOARD && u === PAGE_OWNER);
    vi.stubGlobal('fetch', fetchImpl);
    dbState.selectResults = [
      [],
      [
        automationRow({ id: 'auto-nonreader', created_by: COLLEAGUE, trigger_source: 'bench', trigger_event: 'report.delivered' }),
        automationRow({ id: 'auto-reader', created_by: PAGE_OWNER, trigger_source: 'bench', trigger_event: 'report.delivered' }),
      ],
      [],
    ];
    const app = await buildIngestApp();
    await ingest(app, 'bench', 'report.delivered', {
      report_id: REPORT,
      dashboard_id: DASHBOARD,
      name: 'Weekly pipeline',
      delivery_method: 'email',
      delivery_target: 'board@example.test',
      export_format: 'pdf',
    });
    expect(executions().map((v) => v.automation_id)).toEqual(['auto-reader']);
    expect(JSON.stringify(dbState.inserted)).not.toContain('auto-nonreader');
    await app.close();
  });
});

describe('private subjects for agent runner webhooks', () => {
  beforeEach(() => {
    vi.resetModules();
    dbState.selectResults = [];
    dbState.inserted = [];
  });

  it("delivers booking.created only to a runner whose account may read the booking", async () => {
    const runner = (id: string, userId: string) => ({
      runner_id: id,
      user_id: userId,
      org_id: ORG,
      webhook_url: `https://${id}.example.com/hook`,
      webhook_enabled: true,
      webhook_event_filter: ['*'],
      agent_policy_enabled: true,
    });
    dbState.selectResults = [[runner('r-owner', PAGE_OWNER), runner('r-colleague', COLLEAGUE)]];
    const { dispatchToSubscribedRunners } = await import('../src/services/webhook-dispatch-hook.js');
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const event = { source: 'book', eventType: 'booking.created', payload: bookingPayload };
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;
    const visibility = createEventVisibilityChecker({
      orgId: ORG,
      event,
      logger,
      fetchImpl: preflight((u, type) => type === 'book.event' && u === PAGE_OWNER).fetchImpl,
    });
    const n = await dispatchToSubscribedRunners(
      {} as any,
      {
        orgId: ORG,
        eventId: '00000000-0000-4000-8000-0000000000ee',
        source: event.source,
        eventType: event.eventType,
        payload: event.payload,
        visibility,
      },
      logger,
    );
    expect(n).toBe(1);
    expect(dbState.inserted.map((v) => v.runner_id)).toEqual(['r-owner']);
  });
});
