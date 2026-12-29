import { describe, it, expect, vi, beforeEach } from 'vitest';

// Links to a beacon that leave the app (Bolt payload beacon.url and
// notification deep links) must name the beacon by UUID. Slugs are unique
// only inside one org, so a slug link would open whichever beacon has that
// slug in the org that is active when the link is clicked.

const h = vi.hoisted(() => ({
  select: vi.fn(),
  execute: vi.fn(),
  queueAdd: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.select,
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: h.execute,
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PUBLIC_URL: 'https://example.test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
  },
}));

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: h.queueAdd })),
}));

function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) {
    obj[m] = vi.fn().mockReturnValue(obj);
  }
  return obj;
}

const BEACON_ID = '00000000-0000-4000-8000-000000000200';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000003';

describe('beacon links that leave the app use the UUID', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.select.mockImplementation(() => chainable([]));
  });

  it('the Bolt payload beacon.url names the beacon by id', async () => {
    const { buildBeaconEventPayload } = await import('../src/lib/enrich-beacon-event.js');
    const payload = (await buildBeaconEventPayload(
      {
        id: BEACON_ID,
        slug: 'onboarding',
        title: 'Onboarding',
        summary: null,
        status: 'Active',
        visibility: 'Organization',
        version: 1,
        created_by: USER_ID,
        owned_by: USER_ID,
        project_id: null,
        organization_id: ORG_ID,
        expires_at: new Date('2027-01-01'),
        last_verified_at: null,
        last_verified_by: null,
        verification_count: 0,
        created_at: new Date('2026-01-01'),
        updated_at: new Date('2026-01-01'),
        retired_at: null,
      },
      USER_ID,
    )) as { beacon: { url: string } };

    expect(payload.beacon.url).toBe(`https://example.test/beacon/${BEACON_ID}`);
  });

  it('notification deep links open the beacon by id on the SPA detail route', async () => {
    h.execute.mockResolvedValueOnce([
      {
        id: BEACON_ID,
        slug: 'onboarding',
        title: 'Onboarding',
        owned_by: USER_ID,
        project_id: null,
        organization_id: ORG_ID,
      },
    ]);

    const { notifyBeaconEvent } = await import('../src/services/notification.service.js');
    await notifyBeaconEvent(
      { type: 'beacon.agent_verified', beaconId: BEACON_ID, recipientIds: [USER_ID] },
      'redis://localhost:6379',
    );

    expect(h.queueAdd).toHaveBeenCalledTimes(1);
    const job = h.queueAdd.mock.calls[0][1] as { deep_link: string };
    expect(job.deep_link).toBe(`/beacon/${BEACON_ID}`);
  });
});
