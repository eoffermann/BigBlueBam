import { describe, it, expect, vi, beforeEach } from 'vitest';

// Service-level rules for agent runner webhooks: the runner itself, the
// member who created its service account, org admins/owners and SuperUsers
// may manage it; other members may not. A delivery is only redelivered to
// the URL it was made for. Members only list deliveries of runners they
// manage.

const { dbState, mockDb } = vi.hoisted(() => {
  const dbState = {
    selectResults: [] as unknown[][],
    updates: [] as unknown[],
  };
  function chain(result: unknown[]) {
    const c: any = {};
    for (const m of ['from', 'where', 'orderBy', 'leftJoin', 'innerJoin', 'limit']) {
      c[m] = vi.fn(() => c);
    }
    c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return c;
  }
  const mockDb = {
    select: vi.fn(() => chain(dbState.selectResults.shift() ?? [])),
    update: vi.fn(() => ({
      set: vi.fn((v: unknown) => {
        dbState.updates.push(v);
        return { where: vi.fn(async () => []) };
      }),
    })),
    insert: vi.fn(),
    delete: vi.fn(),
  };
  return { dbState, mockDb };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
}));

// Whether a service-account actor's creator is still a member or above
// (service-account-standing.ts, tested on its own). Users listed here are
// not in standing.
const { lapsed } = vi.hoisted(() => ({ lapsed: new Set<string>() }));
vi.mock('../src/services/service-account-standing.js', () => ({
  serviceAccountUserAllowed: vi.fn(async (userId: string) => !lapsed.has(userId)),
  serviceAccountCreatorAllows: vi.fn(async () => true),
}));

import {
  canManageRunnerWebhook,
  configureWebhook,
  listDeliveries,
  redeliver,
  rotateWebhookSecret,
} from '../src/services/agent-webhook.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const RUNNER_USER = '22222222-2222-4222-8222-222222222222';
const CREATOR = '33333333-3333-4333-8333-333333333333';
const OTHER_MEMBER = '44444444-4444-4444-8444-444444444444';
const ADMIN = '55555555-5555-4555-8555-555555555555';

const runnerRow = {
  id: 'runner-1',
  org_id: ORG,
  user_id: RUNNER_USER,
  webhook_url: 'https://receiver.example.com/hook',
  webhook_enabled: true,
};

const actor = (id: string, role: string, is_superuser = false) => ({ id, org_id: ORG, role, is_superuser });
const input = { webhook_url: 'https://receiver.example.com/new', event_filter: ['bam:task.moved'] };

beforeEach(() => {
  dbState.selectResults = [];
  dbState.updates = [];
  lapsed.clear();
  vi.clearAllMocks();
});

describe('canManageRunnerWebhook', () => {
  const runner = { user_id: RUNNER_USER, creator_id: CREATOR };
  it.each([
    ['the runner itself', actor(RUNNER_USER, 'member'), true],
    ['its creator, a member', actor(CREATOR, 'member'), true],
    ['an org admin', actor(ADMIN, 'admin'), true],
    ['an org owner', actor(ADMIN, 'owner'), true],
    ['a SuperUser', actor(ADMIN, 'member', true), true],
    ['another member', actor(OTHER_MEMBER, 'member'), false],
    ['its creator, now a viewer', actor(CREATOR, 'viewer'), false],
    ['its creator, now a guest', actor(CREATOR, 'guest'), false],
  ])('%s -> %s', (_label, a, expected) => {
    expect(canManageRunnerWebhook(a, runner, true)).toBe(expected);
  });

  it.each([
    ['the runner itself', actor(RUNNER_USER, 'member'), false],
    ['a service account that created the runner', actor(CREATOR, 'member'), false],
    ['an org admin', actor(ADMIN, 'admin'), true],
  ])('%s whose own creator is no longer a member or above -> %s', (_label, a, expected) => {
    expect(canManageRunnerWebhook(a, runner, false)).toBe(expected);
  });
});

describe('a runner whose service account a viewer or guest created', () => {
  it('cannot configure its own webhook', async () => {
    lapsed.add(RUNNER_USER);
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(
      RUNNER_USER,
      actor(RUNNER_USER, 'member'),
      { webhook_url: 'https://elsewhere.example.com/h', event_filter: ['*'] },
      null,
    );
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(dbState.updates).toEqual([]);
  });

  it('cannot rotate its own secret', async () => {
    lapsed.add(RUNNER_USER);
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await rotateWebhookSecret(RUNNER_USER, actor(RUNNER_USER, 'member'), null);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('cannot redeliver its own deliveries', async () => {
    lapsed.add(RUNNER_USER);
    dbState.selectResults = [
      [
        {
          delivery: { id: 'd1', org_id: ORG, runner_id: 'runner-1', target_url: runnerRow.webhook_url },
          runner_enabled: true,
          runner_org: ORG,
          runner_user_id: RUNNER_USER,
          runner_url: runnerRow.webhook_url,
        },
      ],
      [{ created_by: CREATOR }],
    ];
    const enqueue = vi.fn(async () => 'job');
    const res = await redeliver('d1', actor(RUNNER_USER, 'member'), enqueue);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('lists no deliveries', async () => {
    lapsed.add(RUNNER_USER);
    const rows = await listDeliveries(actor(RUNNER_USER, 'member'));
    expect(rows).toEqual([]);
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('an org admin can still repoint or clear it', async () => {
    lapsed.add(RUNNER_USER);
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(RUNNER_USER, actor(ADMIN, 'admin'), input, null);
    expect(res.ok).toBe(true);
  });
});

describe('configureWebhook', () => {
  it('refuses a member who did not create the runner and writes nothing', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(RUNNER_USER, actor(OTHER_MEMBER, 'member'), input, null);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(dbState.updates).toEqual([]);
  });

  it('lets the member who created the runner configure it', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(RUNNER_USER, actor(CREATOR, 'member'), input, null);
    expect(res.ok).toBe(true);
    expect(dbState.updates).toHaveLength(1);
  });

  it('lets the runner configure its own webhook', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(RUNNER_USER, actor(RUNNER_USER, 'member'), input, null);
    expect(res.ok).toBe(true);
  });

  it('lets an org admin configure any runner in the org', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await configureWebhook(RUNNER_USER, actor(ADMIN, 'admin'), input, null);
    expect(res.ok).toBe(true);
  });

  it('refuses a guest before looking anything up', async () => {
    const res = await configureWebhook(RUNNER_USER, actor(OTHER_MEMBER, 'guest'), input, null);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(mockDb.select).not.toHaveBeenCalled();
  });
});

describe('rotateWebhookSecret', () => {
  it('refuses a member who did not create the runner', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await rotateWebhookSecret(RUNNER_USER, actor(OTHER_MEMBER, 'member'), null);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(dbState.updates).toEqual([]);
  });

  it('lets the creator rotate', async () => {
    dbState.selectResults = [[runnerRow], [{ created_by: CREATOR }]];
    const res = await rotateWebhookSecret(RUNNER_USER, actor(CREATOR, 'member'), null);
    expect(res.ok).toBe(true);
  });
});

describe('redeliver', () => {
  const deliveryRow = (target_url: string | null) => ({
    delivery: { id: 'd1', org_id: ORG, runner_id: 'runner-1', target_url },
    runner_enabled: true,
    runner_org: ORG,
    runner_user_id: RUNNER_USER,
    runner_url: runnerRow.webhook_url,
  });

  it('refuses to send a delivery to a URL configured after it was made', async () => {
    dbState.selectResults = [[deliveryRow('https://old-receiver.example.com/hook')], [{ created_by: CREATOR }]];
    const enqueue = vi.fn(async () => 'job');
    const res = await redeliver('d1', actor(ADMIN, 'admin'), enqueue);
    expect(res).toEqual({ ok: false, code: 'TARGET_CHANGED' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(dbState.updates).toEqual([]);
  });

  it('refuses rows that predate recorded target URLs', async () => {
    dbState.selectResults = [[deliveryRow(null)], [{ created_by: CREATOR }]];
    const enqueue = vi.fn(async () => 'job');
    const res = await redeliver('d1', actor(ADMIN, 'admin'), enqueue);
    expect(res).toEqual({ ok: false, code: 'TARGET_CHANGED' });
  });

  it('refuses a member who does not manage the runner', async () => {
    dbState.selectResults = [[deliveryRow(runnerRow.webhook_url)], [{ created_by: CREATOR }]];
    const enqueue = vi.fn(async () => 'job');
    const res = await redeliver('d1', actor(OTHER_MEMBER, 'member'), enqueue);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('redelivers to the same URL for the creator', async () => {
    dbState.selectResults = [[deliveryRow(runnerRow.webhook_url)], [{ created_by: CREATOR }]];
    const enqueue = vi.fn(async () => 'job-7');
    const res = await redeliver('d1', actor(CREATOR, 'member'), enqueue);
    expect(res).toEqual({ ok: true, id: 'd1', status: 'pending', enqueued_job_id: 'job-7' });
  });
});

describe('listDeliveries', () => {
  const delivery = {
    id: 'd1',
    runner_id: 'runner-1',
    event_id: 'e1',
    event_source: 'bam',
    event_type: 'task.moved',
    status: 'delivered',
    attempt_count: 1,
    response_status_code: 200,
    last_error: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    delivered_at: null,
    next_retry_at: null,
  };

  it('returns nothing to a member who manages no runner', async () => {
    dbState.selectResults = [[]];
    const rows = await listDeliveries(actor(OTHER_MEMBER, 'member'));
    expect(rows).toEqual([]);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });

  it('lists the deliveries of a runner the member created', async () => {
    dbState.selectResults = [[{ id: 'runner-1' }], [delivery]];
    const rows = await listDeliveries(actor(CREATOR, 'member'));
    expect(rows.map((r) => r.id)).toEqual(['d1']);
  });

  it('lists every delivery in the org for an admin without narrowing', async () => {
    dbState.selectResults = [[delivery]];
    const rows = await listDeliveries(actor(ADMIN, 'admin'));
    expect(rows).toHaveLength(1);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });
});
