import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// Org-level events are checked against the read gate their app's REST read
// enforces, not org membership alone; participant events reach only the
// people they name (and org admins only where the event allows it); and
// subjects named by a nested path or by a link type are checked.
//   - blast campaign.sent: blast.campaign.get with the viewer floor, so a
//     guest, or a member demoted to guest, gets no execution; a viewer does;
//   - book connection.synced goes to the connection's user only;
//   - bureau knock.* go to the visitor and the room owner only;
//   - platform agent.webhook.disabled reaches the runner's own account;
//   - brief document.promoted is checked against the nested beacon.id;
//   - bearing kr.linked is checked against its link target by target type,
//     and a target of a kind that cannot be checked is not delivered.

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

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn(async () => ({ id: 'job-1' }));
    async close() {}
  },
}));

vi.mock('../src/services/catalog-drift-detector.js', () => ({
  detectCatalogDrift: vi.fn(async () => undefined),
}));

const ORG = '00000000-0000-4000-8000-000000000001';
const GUEST = '00000000-0000-4000-8000-0000000000a1';
const DEMOTED = '00000000-0000-4000-8000-0000000000a2';
const VIEWER = '00000000-0000-4000-8000-0000000000a3';
const ADMIN = '00000000-0000-4000-8000-0000000000a4';
const VISITOR = '00000000-0000-4000-8000-0000000000a5';
const ROOM_OWNER = '00000000-0000-4000-8000-0000000000a6';
const RUNNER_ACCOUNT = '00000000-0000-4000-8000-0000000000a7';
const CAMPAIGN = '00000000-0000-4000-8000-0000000000c1';
const BEACON = '00000000-0000-4000-8000-0000000000c2';
const DOCUMENT = '00000000-0000-4000-8000-0000000000c3';
const GOAL = '00000000-0000-4000-8000-0000000000c4';
const KR = '00000000-0000-4000-8000-0000000000c5';
const TARGET = '00000000-0000-4000-8000-0000000000c6';

const FROM_ADDRESS = 'launch@example.test';

/** Org roles, as the api resolves them; DEMOTED was a member, now a guest. */
const ROLE: Record<string, string> = {
  [GUEST]: 'guest',
  [DEMOTED]: 'guest',
  [VIEWER]: 'viewer',
  [ADMIN]: 'admin',
  [VISITOR]: 'member',
  [ROOM_OWNER]: 'member',
  [RUNNER_ACCOUNT]: 'member',
};
const RANK: Record<string, number> = { guest: 0, viewer: 1, member: 2, admin: 3, owner: 4 };

interface Asked {
  asker: string;
  type: string;
  id: string;
  read_gate?: { permission: string; viewer_floor: boolean };
}

/**
 * The api's can-access: everyone listed is an org member; 'org.admin' for
 * admins; 'org.read_gate' passes the viewer floor from viewer up (the
 * permission itself is not enforced here, as with
 * BBB_PERMISSIONS_ENFORCE=off); entities by `entity`.
 */
function api(entity: (userId: string, type: string, id: string) => boolean = () => true) {
  const asked: Asked[] = [];
  const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    asked.push({ asker: body.asker_user_id, type: body.entity_type, id: body.entity_id, read_gate: body.read_gate });
    const rank = RANK[ROLE[body.asker_user_id] ?? 'none'] ?? -1;
    let allowed: boolean;
    if (body.entity_type === 'org') allowed = rank >= 0;
    else if (body.entity_type === 'org.admin') allowed = rank >= RANK.admin!;
    else if (body.entity_type === 'org.read_gate') {
      allowed = !!body.read_gate && rank >= 0 && (!body.read_gate.viewer_floor || rank >= RANK.viewer!);
    } else allowed = entity(body.asker_user_id, body.entity_type, body.entity_id);
    return new Response(JSON.stringify({ allowed }), { status: 200 });
  });
  return { fetchImpl, asked };
}

const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;

function automationRow(overrides: Record<string, unknown>) {
  return {
    automation: {
      id: 'auto-x',
      org_id: ORG,
      project_id: null,
      name: 'rule',
      enabled: true,
      trigger_source: 'blast',
      trigger_event: 'campaign.sent',
      trigger_filter: null,
      max_executions_per_hour: 100,
      cooldown_seconds: 0,
      max_chain_depth: 5,
      template_strict: false,
      created_by: VIEWER,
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

// blast-api campaigns.routes.ts publishes campaign.sent with flat keys.
const campaignSent = {
  'campaign.id': CAMPAIGN,
  'campaign.name': 'Launch',
  'campaign.subject': 'We are live',
  'campaign.from_email': FROM_ADDRESS,
  'campaign.recipient_count': 1200,
};

describe('org-level events are checked against their REST read gate', () => {
  beforeEach(() => {
    vi.resetModules();
    dbState.selectResults = [];
    dbState.inserted = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives guest-owned and demoted users' automations no campaign.sent, and runs a viewer's", async () => {
    const { fetchImpl, asked } = api();
    vi.stubGlobal('fetch', fetchImpl);
    dbState.selectResults = [
      [], // agent runners
      [
        automationRow({ id: 'auto-guest', created_by: GUEST }),
        automationRow({ id: 'auto-demoted', created_by: VIEWER, actions_updated_by: DEMOTED }),
        automationRow({ id: 'auto-viewer', created_by: VIEWER }),
      ],
      [], // the viewer's automation's conditions
    ];
    const app = await buildIngestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/events/ingest',
      headers: { 'x-internal-secret': 's'.repeat(32) },
      payload: { event_type: 'campaign.sent', source: 'blast', org_id: ORG, payload: campaignSent },
    });
    expect(res.statusCode).toBe(200);
    const rows = dbState.inserted.filter((v) => 'automation_id' in v);
    expect(rows.map((v) => v.automation_id)).toEqual(['auto-viewer']);
    expect(JSON.stringify(rows[0])).toContain(FROM_ADDRESS);
    expect(JSON.stringify(dbState.inserted)).not.toContain('auto-guest');
    expect(JSON.stringify(dbState.inserted)).not.toContain('auto-demoted');
    expect(asked).toContainEqual({
      asker: GUEST,
      type: 'org.read_gate',
      id: ORG,
      read_gate: { permission: 'blast.campaign.get', viewer_floor: true },
    });
    await app.close();
  });

  it('sends each org-level event the gate its REST read enforces', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const cases: Array<[string, string, Asked['read_gate'] | undefined]> = [
      ['bearing', 'period.activated', { permission: 'bearing.period.list', viewer_floor: false }],
      ['bearing', 'goal.deleted', { permission: 'bearing.goal.get', viewer_floor: false }],
      ['brief', 'document.cleanup_completed', { permission: 'brief.document.list', viewer_floor: true }],
      ['platform', 'catalog.drift_detected', { permission: 'bolt.event.list', viewer_floor: false }],
      // Bureau floor reads check membership only: no gate is asked.
      ['bureau', 'user.entered_room', undefined],
    ];
    for (const [source, eventType, gate] of cases) {
      const { fetchImpl, asked } = api();
      const checker = createEventVisibilityChecker({
        orgId: ORG,
        event: { source, eventType, payload: {} },
        logger,
        fetchImpl,
      });
      expect(await checker.userCanSeeEvent(VIEWER), `${source}:${eventType}`).toBe(true);
      const gates = asked.filter((a) => a.type === 'org.read_gate').map((a) => a.read_gate);
      expect(gates, `${source}:${eventType}`).toEqual(gate ? [gate] : []);
    }
  });
});

describe('participant events', () => {
  async function checkerFor(source: string, eventType: string, payload: Record<string, unknown>) {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    return createEventVisibilityChecker({ orgId: ORG, event: { source, eventType, payload }, logger, fetchImpl: api().fetchImpl });
  }

  it("sends book connection.synced to the connection's user only, not to org admins", async () => {
    const checker = await checkerFor('book', 'connection.synced', {
      connection: { id: TARGET, user_id: VISITOR, provider: 'ics' },
      result: { imported: 3 },
    });
    expect(await checker.userCanSeeEvent(VISITOR)).toBe(true);
    expect(await checker.userCanSeeEvent(ADMIN)).toBe(false);
  });

  it('sends a bureau knock, with its message, to the visitor and room owner only', async () => {
    for (const eventType of ['knock.requested', 'knock.resolved']) {
      const checker = await checkerFor('bureau', eventType, {
        knock: { id: TARGET },
        room: { id: GOAL },
        visitor: { id: VISITOR },
        owner: { id: ROOM_OWNER },
        message: 'can I come in about the offer?',
      });
      expect(await checker.userCanSeeEvent(VISITOR), eventType).toBe(true);
      expect(await checker.userCanSeeEvent(ROOM_OWNER), eventType).toBe(true);
      expect(await checker.userCanSeeEvent(ADMIN), eventType).toBe(false);
    }
  });

  it("sends agent.webhook.disabled, as the worker publishes it, to the runner's own account", async () => {
    // apps/worker/src/jobs/agent-webhook-dispatch.job.ts circuit breaker.
    const checker = await checkerFor('platform', 'agent.webhook.disabled', {
      runner: { id: TARGET, agent_user_id: RUNNER_ACCOUNT, webhook_url: 'https://r.example.test/h' },
      runner_id: TARGET,
      consecutive_failures: 20,
      reason: 'circuit_breaker',
    });
    expect(await checker.userCanSeeEvent(RUNNER_ACCOUNT)).toBe(true);
    expect(await checker.userCanSeeEvent(ADMIN)).toBe(true);
    expect(await checker.userCanSeeEvent(VISITOR)).toBe(false);
  });
});

describe('subjects named by a nested path or a link type', () => {
  it('checks brief document.promoted against the nested beacon.id it is sent with', async () => {
    const { extractEventSubjects, createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    // brief-api lib/enrich-document-event.ts: beacon: { id, slug }.
    const event = {
      source: 'brief',
      eventType: 'document.promoted',
      payload: { document: { id: DOCUMENT, title: 'Plan' }, beacon: { id: BEACON, slug: 'plan' } },
    };
    expect(extractEventSubjects(event).subjects).toContainEqual({ type: 'beacon.entry', id: BEACON });
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event,
      logger,
      fetchImpl: api((_u, type) => type !== 'beacon.entry').fetchImpl,
    });
    expect(await checker.userCanSeeEvent(VIEWER)).toBe(false);
  });

  it('checks bearing kr.linked against its link target, by target type', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    // bearing-api routes/key-results.ts POST /key-results/:id/links.
    const linked = (target_type: unknown) => ({
      source: 'bearing',
      eventType: 'kr.linked',
      payload: {
        key_result: { id: KR, goal_id: GOAL },
        goal: { id: GOAL },
        link: { link_type: 'progress', target_type, target_id: TARGET, linked_entity_id: TARGET },
      },
    });
    const task = extractEventSubjects(linked('task'));
    expect(task.complete).toBe(true);
    expect(task.subjects).toEqual(
      expect.arrayContaining([
        { type: 'bearing.goal', id: GOAL },
        { type: 'bam.task', id: TARGET },
      ]),
    );
    expect(extractEventSubjects(linked('sprint')).subjects).toContainEqual({ type: 'bam.sprint', id: TARGET });
    expect(extractEventSubjects(linked('project')).subjects).toContainEqual({ type: 'bam.project', id: TARGET });
    // An epic has no preflight entity type, and a missing type names nothing
    // checkable: neither is delivered.
    expect(extractEventSubjects(linked('epic')).complete).toBe(false);
    expect(extractEventSubjects(linked(undefined)).complete).toBe(false);
  });

  it('does not deliver kr.linked to a user who may read the goal but not the linked task', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: {
        source: 'bearing',
        eventType: 'kr.linked',
        payload: {
          key_result: { id: KR, goal_id: GOAL },
          goal: { id: GOAL },
          link: { link_type: 'progress', target_type: 'task', target_id: TARGET, linked_entity_id: TARGET },
        },
      },
      logger,
      fetchImpl: api((_u, type) => type !== 'bam.task').fetchImpl,
    });
    expect(await checker.userCanSeeEvent(VIEWER)).toBe(false);
  });
});
