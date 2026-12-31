import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// Events reach an automation or an agent runner only when the user it acts
// for may read the event's subject. An automation whose owner is not in a
// DM or private channel never runs on, or records, its messages; skipped
// executions never store the payload; a runner only receives events its
// service account may read, and each delivery records the URL it was for.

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
const CHANNEL = '00000000-0000-4000-8000-0000000000c1';
const MESSAGE = '00000000-0000-4000-8000-0000000000d1';
const PARTICIPANT = '00000000-0000-4000-8000-0000000000a1';
const OUTSIDER = '00000000-0000-4000-8000-0000000000a2';
const PROJECT_A = '00000000-0000-4000-8000-0000000000f1';
const PROJECT_B = '00000000-0000-4000-8000-0000000000f2';
const TASK = '00000000-0000-4000-8000-0000000000e1';
const DM_TEXT = 'a direct message between two people';

const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;

/** Preflight stub: only PARTICIPANT can see the DM channel and message. */
function preflightFetch(allowed: (userId: string, type: string, id: string) => boolean) {
  return vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    return new Response(
      JSON.stringify({ allowed: allowed(body.asker_user_id, body.entity_type, body.entity_id) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
}

// An org-level event (ORG_LEVEL_EVENTS) whose REST read checks org
// membership only (Bureau floor presence), so it is checked against the org
// alone. Org-level events with a read gate: test/event-read-gates.test.ts.
const orgLevelEvent = {
  source: 'bureau',
  eventType: 'status.changed',
  payload: { status: { current: 'busy' } },
};

const dmEvent = {
  source: 'banter',
  eventType: 'message.posted',
  payload: {
    message: { id: MESSAGE, content: DM_TEXT },
    channel: { id: CHANNEL, type: 'dm' },
  },
};

describe('extractEventSubjects', () => {
  it('reads the channel and message from a Banter event', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects(dmEvent);
    expect(out.complete).toBe(true);
    expect(out.subjects).toEqual([
      { type: 'banter.channel', id: CHANNEL },
      { type: 'banter.message', id: MESSAGE },
    ]);
  });

  it('marks a Banter event that names no channel or message as not deliverable', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects({
      source: 'banter',
      eventType: 'message.posted',
      payload: { message: { content: DM_TEXT } },
    });
    expect(out.complete).toBe(false);
  });

  it('checks a deleted task against its project', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects({
      source: 'bam',
      eventType: 'task.deleted',
      payload: { task_id: TASK, task: { id: TASK, project_id: PROJECT_A } },
    });
    expect(out.subjects).toEqual([{ type: 'bam.project', id: PROJECT_A }]);
  });

  it('reads a task and its project from a Bam event', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects({
      source: 'bam',
      eventType: 'task.created',
      payload: { task: { id: TASK, project_id: PROJECT_A }, project: { id: PROJECT_A } },
    });
    expect(out.subjects).toEqual([
      { type: 'bam.task', id: TASK },
      { type: 'bam.project', id: PROJECT_A },
    ]);
  });
});

describe('events about particular people', () => {
  const ADMIN_USER = '00000000-0000-4000-8000-0000000000a9';
  const APPROVER = '00000000-0000-4000-8000-0000000000b1';
  const PROPOSER = '00000000-0000-4000-8000-0000000000b2';
  const RUNNER_ACCOUNT = '00000000-0000-4000-8000-0000000000b3';
  // Everyone may act in the org; only ADMIN_USER is an org admin.
  const fetchImpl = () =>
    preflightFetch((u, type) => (type === 'org.admin' ? u === ADMIN_USER : true));

  const proposalCreated = {
    source: 'platform',
    eventType: 'proposal.created',
    payload: {
      proposal: {
        id: '00000000-0000-4000-8000-0000000000b9',
        approver_id: APPROVER,
        actor_id: PROPOSER,
        proposed_action: 'bond.deal.close',
      },
    },
  };

  it('a proposal goes to its approver, its author and org admins only', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const checker = createEventVisibilityChecker({ orgId: ORG, event: proposalCreated, logger, fetchImpl: fetchImpl() });
    expect(await checker.userCanSeeEvent(APPROVER)).toBe(true);
    expect(await checker.userCanSeeEvent(PROPOSER)).toBe(true);
    expect(await checker.userCanSeeEvent(ADMIN_USER)).toBe(true);
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(false);
  });

  it('an approval request goes to its approver, its requester and org admins only', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: {
        source: 'platform',
        eventType: 'approval.requested',
        payload: { approver: { id: APPROVER }, requester: { id: PROPOSER }, body: 'please approve' },
      },
      logger,
      fetchImpl: fetchImpl(),
    });
    expect(await checker.userCanSeeEvent(APPROVER)).toBe(true);
    expect(await checker.userCanSeeEvent(PROPOSER)).toBe(true);
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(false);
  });

  it("a runner's webhook health events go to that runner and org admins, not other runners", async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const disabled = createEventVisibilityChecker({
      orgId: ORG,
      event: {
        source: 'platform',
        eventType: 'agent.webhook.disabled',
        payload: { runner: { id: 'r1', agent_user_id: RUNNER_ACCOUNT, webhook_url: 'https://x.example/h' } },
      },
      logger,
      fetchImpl: fetchImpl(),
    });
    expect(await disabled.userCanSeeEvent(RUNNER_ACCOUNT)).toBe(true);
    expect(await disabled.userCanSeeEvent(ADMIN_USER)).toBe(true);
    expect(await disabled.userCanSeeEvent(OUTSIDER)).toBe(false);

    const deadLettered = createEventVisibilityChecker({
      orgId: ORG,
      event: {
        source: 'platform',
        eventType: 'agent.webhook.dead_lettered',
        payload: { delivery: { id: 'd1', runner_id: 'r1', event_source: 'banter' } },
      },
      logger,
      fetchImpl: fetchImpl(),
    });
    expect(await deadLettered.userCanSeeEvent(ADMIN_USER)).toBe(true);
    expect(await deadLettered.userCanSeeEvent(RUNNER_ACCOUNT)).toBe(false);
  });

  it('other platform events are not limited to particular people', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: { source: 'platform', eventType: 'catalog.drift_detected', payload: { drift: { source: 'x' } } },
      logger,
      fetchImpl: fetchImpl(),
    });
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(true);
  });

  it('a Blast engagement event is checked against the recipient contact', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const CONTACT = '00000000-0000-4000-8000-0000000000c9';
    const out = extractEventSubjects({
      source: 'blast',
      eventType: 'engagement.opened',
      payload: { campaign: { id: '00000000-0000-4000-8000-0000000000ca' }, contact: { id: CONTACT }, to_email: 'r@example.test' },
    });
    expect(out.subjects).toEqual([{ type: 'bond.contact', id: CONTACT }]);
  });
});

describe('createEventVisibilityChecker', () => {
  it('lets a participant see a DM and refuses everyone else', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch((u) => u === PARTICIPANT);
    const checker = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl });
    expect(await checker.userCanSeeEvent(PARTICIPANT)).toBe(true);
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(false);
    const firstBody = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(firstBody).toMatchObject({ asker_user_id: PARTICIPANT, org_id: ORG });
    expect(fetchImpl.mock.calls[0]![0]).toBe('http://api:4000/internal/visibility/can-access');
  });

  it('asks once per user and subject', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch(() => true);
    const checker = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl });
    await checker.userCanSeeEvent(PARTICIPANT);
    await checker.userCanSeeEvent(PARTICIPANT);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // org + channel + message, once each
  });

  it('prewarm checks each user once, and later checks read the cached answers', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch((u) => u === PARTICIPANT);
    const checker = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl });
    await checker.prewarm([PARTICIPANT, OUTSIDER, PARTICIPANT]);
    expect(fetchImpl).toHaveBeenCalledTimes(6); // two users x (org + channel + message)
    expect(await checker.userCanSeeEvent(PARTICIPANT)).toBe(true);
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('prewarm runs a few users at a time rather than one after another', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response(JSON.stringify({ allowed: true }), { status: 200 });
    });
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: orgLevelEvent,
      logger,
      fetchImpl,
    });
    const users = Array.from({ length: 10 }, (_, i) => `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`);
    await checker.prewarm(users);
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('refuses when the preflight errors or is unreachable', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const failing = vi.fn(async () => new Response('nope', { status: 500 }));
    const c1 = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl: failing });
    expect(await c1.userCanSeeEvent(PARTICIPANT)).toBe(false);
    const throwing = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const c2 = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl: throwing });
    expect(await c2.userCanSeeEvent(PARTICIPANT)).toBe(false);
  });

  it('delivers an org-level event to a user who may act in the org', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch((_u, type, id) => type === 'org' && id === ORG);
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: orgLevelEvent,
      logger,
      fetchImpl,
    });
    expect(await checker.userCanSeeEvent(PARTICIPANT)).toBe(true);
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body).toMatchObject({ asker_user_id: PARTICIPANT, entity_type: 'org', entity_id: ORG, org_id: ORG });
  });

  it('delivers nothing, even an org-level event, to a user who may not act in the org', async () => {
    // e.g. a service account whose creator is now a viewer or guest: the
    // api answers the org check with allowed: false.
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch((u, type) => !(type === 'org' && u === OUTSIDER));
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: orgLevelEvent,
      logger,
      fetchImpl,
    });
    expect(await checker.userCanSeeEvent(OUTSIDER)).toBe(false);
    const dm = createEventVisibilityChecker({ orgId: ORG, event: dmEvent, logger, fetchImpl });
    expect(await dm.userCanSeeEvent(OUTSIDER)).toBe(false);
  });
});

function automationRow(overrides: Record<string, unknown>) {
  return {
    automation: {
      id: 'auto-x',
      org_id: ORG,
      project_id: null,
      name: 'rule',
      enabled: true,
      trigger_source: 'banter',
      trigger_event: 'message.posted',
      trigger_filter: null,
      max_executions_per_hour: 100,
      cooldown_seconds: 0,
      max_chain_depth: 5,
      template_strict: false,
      created_by: PARTICIPANT,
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

describe('POST /v1/events/ingest', () => {
  beforeEach(() => {
    vi.resetModules();
    dbState.selectResults = [];
    dbState.inserted = [];
    queueAdd.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs a participant-owned automation on a DM and nothing at all for an outsider-owned one', async () => {
    vi.stubGlobal('fetch', preflightFetch((u) => u === PARTICIPANT));
    // The dispatch hook's runner query comes first (no runners), then the
    // automation match, then the participant automation's conditions.
    dbState.selectResults = [
      [],
      [
        automationRow({ id: 'auto-outsider', created_by: OUTSIDER }),
        automationRow({ id: 'auto-participant', created_by: PARTICIPANT }),
      ],
      [],
    ];
    const app = await buildIngestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/events/ingest',
      headers: { 'x-internal-secret': 's'.repeat(32) },
      payload: { event_type: 'message.posted', source: 'banter', org_id: ORG, payload: dmEvent.payload },
    });
    expect(res.statusCode).toBe(200);
    const executions = dbState.inserted.filter((v) => 'automation_id' in v);
    expect(executions.map((v) => v.automation_id)).toEqual(['auto-participant']);
    expect(res.json().data.matched).toBe(1);
    await app.close();
  });

  it('does not run an automation whose actions run as someone who cannot see the event', async () => {
    vi.stubGlobal('fetch', preflightFetch((u) => u === PARTICIPANT));
    dbState.selectResults = [
      [],
      [automationRow({ id: 'auto-mixed', created_by: PARTICIPANT, actions_updated_by: OUTSIDER })],
    ];
    const app = await buildIngestApp();
    await app.inject({
      method: 'POST',
      url: '/v1/events/ingest',
      headers: { 'x-internal-secret': 's'.repeat(32) },
      payload: { event_type: 'message.posted', source: 'banter', org_id: ORG, payload: dmEvent.payload },
    });
    expect(dbState.inserted.filter((v) => 'automation_id' in v)).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it('stores no payload on a skipped execution', async () => {
    vi.stubGlobal('fetch', preflightFetch(() => true));
    dbState.selectResults = [
      [],
      [automationRow({ id: 'auto-never' })],
      [{ field: 'event.message.content', operator: 'equals', value: 'never', logic_group: 'and', sort_order: 0 }],
    ];
    const app = await buildIngestApp();
    await app.inject({
      method: 'POST',
      url: '/v1/events/ingest',
      headers: { 'x-internal-secret': 's'.repeat(32) },
      payload: { event_type: 'message.posted', source: 'banter', org_id: ORG, payload: dmEvent.payload },
    });
    const [row] = dbState.inserted.filter((v) => 'automation_id' in v);
    expect(row!.status).toBe('skipped');
    expect(JSON.stringify(row)).not.toContain(DM_TEXT);
    expect(row!.trigger_event).toMatchObject({ _event_type: 'message.posted', _payload_omitted: true });
    await app.close();
  });

  it('a project-scoped automation ignores events from another project', async () => {
    vi.stubGlobal('fetch', preflightFetch(() => true));
    dbState.selectResults = [
      [],
      [automationRow({ id: 'auto-scoped', project_id: PROJECT_B, trigger_source: 'bam', trigger_event: 'task.created' })],
    ];
    const app = await buildIngestApp();
    await app.inject({
      method: 'POST',
      url: '/v1/events/ingest',
      headers: { 'x-internal-secret': 's'.repeat(32) },
      payload: {
        event_type: 'task.created',
        source: 'bam',
        org_id: ORG,
        project_id: PROJECT_A,
        payload: { task: { id: TASK, project_id: PROJECT_A, title: 'private task' } },
      },
    });
    expect(dbState.inserted.filter((v) => 'automation_id' in v)).toEqual([]);
    await app.close();
  });
});

describe('dispatchToSubscribedRunners', () => {
  beforeEach(() => {
    vi.resetModules();
    dbState.selectResults = [];
    dbState.inserted = [];
    queueAdd.mockClear();
  });

  const runner = (id: string, userId: string) => ({
    runner_id: id,
    user_id: userId,
    org_id: ORG,
    webhook_url: `https://${id}.example.com/hook`,
    webhook_enabled: true,
    webhook_event_filter: ['*'],
    agent_policy_enabled: true,
  });

  it('delivers a DM only to a runner whose service account is in it, recording the target URL', async () => {
    dbState.selectResults = [[runner('r-in', PARTICIPANT), runner('r-out', OUTSIDER)]];
    const { dispatchToSubscribedRunners } = await import('../src/services/webhook-dispatch-hook.js');
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const visibility = createEventVisibilityChecker({
      orgId: ORG,
      event: dmEvent,
      logger,
      fetchImpl: preflightFetch((u) => u === PARTICIPANT),
    });
    const n = await dispatchToSubscribedRunners(
      {} as any,
      {
        orgId: ORG,
        eventId: '00000000-0000-4000-8000-0000000000ee',
        source: 'banter',
        eventType: 'message.posted',
        payload: dmEvent.payload,
        visibility,
      },
      logger,
    );
    expect(n).toBe(1);
    expect(dbState.inserted).toHaveLength(1);
    expect(dbState.inserted[0]).toMatchObject({
      runner_id: 'r-in',
      target_url: 'https://r-in.example.com/hook',
    });
  });

  it('sends an event with no subject only to runners whose account may act in the org', async () => {
    // OUTSIDER stands for a service account whose creator is now a viewer
    // or guest; the api refuses its org check.
    dbState.selectResults = [[runner('r-ok', PARTICIPANT), runner('r-lapsed', OUTSIDER)]];
    const { dispatchToSubscribedRunners } = await import('../src/services/webhook-dispatch-hook.js');
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const event = { source: 'platform', eventType: 'catalog.drift_detected', payload: { drift: { source: 'x' } } };
    const visibility = createEventVisibilityChecker({
      orgId: ORG,
      event,
      logger,
      fetchImpl: preflightFetch((u, type) => !(type === 'org' && u === OUTSIDER)),
    });
    const n = await dispatchToSubscribedRunners(
      {} as any,
      {
        orgId: ORG,
        eventId: '00000000-0000-4000-8000-0000000000ed',
        source: event.source,
        eventType: event.eventType,
        payload: event.payload,
        visibility,
      },
      logger,
    );
    expect(n).toBe(1);
    expect(dbState.inserted.map((v) => v.runner_id)).toEqual(['r-ok']);
  });

  it('checks visibility itself when the caller passes no checker', async () => {
    dbState.selectResults = [[runner('r-out', OUTSIDER)]];
    vi.stubGlobal('fetch', preflightFetch(() => false));
    const { dispatchToSubscribedRunners } = await import('../src/services/webhook-dispatch-hook.js');
    const n = await dispatchToSubscribedRunners(
      {} as any,
      {
        orgId: ORG,
        eventId: '00000000-0000-4000-8000-0000000000ef',
        source: 'banter',
        eventType: 'message.posted',
        payload: dmEvent.payload,
      },
      logger,
    );
    expect(n).toBe(0);
    expect(dbState.inserted).toEqual([]);
    vi.unstubAllGlobals();
  });
});
