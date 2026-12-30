import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Work that runs on a user's behalf without that user's request checks the
// user's current standing in the org, not only the standing they had when
// the credential or connection was made:
//
//  - The iCal feed, served by token, serves events only while the user who
//    minted the token is still a viewer or higher in the calendar's org. A
//    token minted by an org guest, or by a user who has left the org or
//    been deactivated, serves nothing.
//  - A calendar connection syncs into its target calendar only while its
//    owner may manage that calendar (the calendar's owner, or an org admin
//    or owner). Otherwise it syncs into the user's own calendar and is
//    re-pinned there. A connection whose owner has left the org does not
//    sync.
//  - Minting an iCal token stores a lasting feed credential, so the mint
//    route requires a read_write API key.

const ORG = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';
const VIEWER = '6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b';
const OTHER = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
const CAL = '8d8d8d8d-8d8d-4d8d-8d8d-8d8d8d8d8d8d';
const OWN_CAL = '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e';
const CONN = 'afafafaf-afaf-4faf-8faf-afafafafafaf';

const h = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  standingQueue: [] as unknown[][],
  executeQueue: [] as unknown[][],
  inserted: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  fetchEvents: { fn: null as null | ((...a: unknown[]) => Promise<unknown[]>) },
}));

vi.mock('../src/db/index.js', () => {
  // The standing lookup (it selects membership_id) answers from its own
  // queue, so every other read keeps its place in selectQueue.
  function chain(queue: unknown[][]) {
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'where', 'limit']) obj[m] = () => obj;
    obj.then = (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(queue.shift() ?? []).then(resolve, reject);
    return obj;
  }
  return {
    db: {
      select: (fields?: Record<string, unknown>) =>
        chain(fields && 'membership_id' in fields ? h.standingQueue : h.selectQueue),
      execute: async () => h.executeQueue.shift() ?? [],
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          h.inserted.push(v);
          const done = Promise.resolve(undefined);
          return Object.assign(done, {
            returning: async () => [{ id: `new-${h.inserted.length}`, ...v }],
          });
        },
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          h.updates.push(v);
          const where = () =>
            Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: 'updated' }] });
          return { where };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
  },
}));
vi.mock('../src/lib/secret-box.js', () => ({
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string | null) => v,
}));
vi.mock('../src/services/calendar-providers/index.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    resolveProvider: () => ({
      fetchEvents: (...a: unknown[]) => h.fetchEvents.fn!(...a),
    }),
  };
});

import { getIcalFeed } from '../src/services/ical.service.js';
import { syncConnection } from '../src/services/external-sync.service.js';

const member = (role: string) => [{ is_active: true, is_superuser: false, membership_id: 'm', role }];
const LEFT_ORG = [{ is_active: true, is_superuser: false, membership_id: null, role: null }];

beforeEach(() => {
  h.selectQueue.length = 0;
  h.standingQueue.length = 0;
  h.executeQueue.length = 0;
  h.inserted.length = 0;
  h.updates.length = 0;
  h.fetchEvents.fn = vi.fn(async () => [
    {
      externalId: 'ext-1',
      title: 'Coconut count',
      description: null,
      location: null,
      startAt: new Date('2026-06-01T10:00:00Z'),
      endAt: new Date('2026-06-01T11:00:00Z'),
      allDay: false,
      status: 'confirmed',
      visibility: 'busy',
    },
  ]);
});

describe('the iCal feed serves only while its minting user is a viewer or higher', () => {
  const tokenRow = [{ id: 't', calendar_id: CAL, user_id: VIEWER, token: 'tok' }];
  const teamCal = [
    { id: CAL, organization_id: ORG, calendar_type: 'team', owner_user_id: null, name: 'Team', timezone: 'UTC' },
  ];

  it('serves nothing for a token minted by an org guest', async () => {
    h.standingQueue.push(member('guest'));
    h.selectQueue.push(tokenRow, teamCal, []);
    await expect(getIcalFeed('tok')).rejects.toThrow('Invalid iCal feed token');
  });

  it('serves nothing for a token whose user has left the org', async () => {
    h.standingQueue.push(LEFT_ORG);
    h.selectQueue.push(tokenRow, teamCal, []);
    await expect(getIcalFeed('tok')).rejects.toThrow('Invalid iCal feed token');
  });

  it('serves nothing for a token whose user has been deactivated', async () => {
    h.standingQueue.push([{ is_active: false, is_superuser: false, membership_id: 'm', role: 'member' }]);
    h.selectQueue.push(tokenRow, teamCal, []);
    await expect(getIcalFeed('tok')).rejects.toThrow('Invalid iCal feed token');
  });

  it('serves the calendar to a token minted by a current viewer', async () => {
    h.standingQueue.push(member('viewer'));
    h.selectQueue.push(tokenRow, teamCal, []);
    const body = await getIcalFeed('tok');
    expect(body).toContain('BEGIN:VCALENDAR');
    expect(body).toContain('X-WR-CALNAME:Team');
  });
});

describe("a calendar connection syncs only into a calendar its owner may manage", () => {
  const connection = [
    {
      id: CONN,
      user_id: VIEWER,
      provider: 'ics',
      name: 'Feed',
      calendar_id: CAL,
      feed_url: 'https://calendar.example.org/a.ics',
      access_token: null,
      refresh_token: null,
      external_calendar_id: 'ics',
      sync_direction: 'inbound',
    },
  ];
  const mirrors = () => h.inserted.filter((v) => 'title' in v && 'calendar_id' in v);

  it("syncs a member's connection that targets a colleague's calendar into the member's own calendar", async () => {
    h.executeQueue.push([{ org_id: ORG }]);
    h.standingQueue.push(member('member'));
    h.selectQueue.push(connection, [{ id: CAL, owner_user_id: OTHER }], [{ id: OWN_CAL }], []);
    const result = await syncConnection(CONN);
    expect(result.status).toBe('active');
    expect(mirrors().length).toBe(1);
    expect(mirrors()[0]!.calendar_id).toBe(OWN_CAL);
    expect(h.updates).toContainEqual({ calendar_id: OWN_CAL });
  });

  it("syncs an org admin's connection into the colleague calendar it targets", async () => {
    h.executeQueue.push([{ org_id: ORG }]);
    h.standingQueue.push(member('admin'));
    h.selectQueue.push(connection, [{ id: CAL, owner_user_id: OTHER }], []);
    const result = await syncConnection(CONN);
    expect(result.status).toBe('active');
    expect(mirrors()[0]!.calendar_id).toBe(CAL);
  });

  it('syncs into the calendar the connection owner owns', async () => {
    h.executeQueue.push([{ org_id: ORG }]);
    h.standingQueue.push(member('member'));
    h.selectQueue.push(connection, [{ id: CAL, owner_user_id: VIEWER }], []);
    await syncConnection(CONN);
    expect(mirrors()[0]!.calendar_id).toBe(CAL);
  });

  it('does not sync a connection whose owner has left the org', async () => {
    h.executeQueue.push([{ org_id: ORG }]);
    h.standingQueue.push(LEFT_ORG);
    h.selectQueue.push(connection, [{ id: CAL, owner_user_id: VIEWER }], []);
    const result = await syncConnection(CONN);
    expect(result.status).toBe('error');
    expect(h.fetchEvents.fn).not.toHaveBeenCalled();
    expect(mirrors()).toEqual([]);
  });
});

describe('minting an iCal feed token', () => {
  async function mint(user: Record<string, unknown>) {
    const { default: icalRoutes } = await import('../src/routes/ical.routes.js');
    const app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = user;
    });
    await app.register(icalRoutes);
    await app.ready();
    try {
      return await app.inject({ method: 'POST', url: `/calendars/${CAL}/ical` });
    } finally {
      await app.close();
    }
  }

  it("is refused to a 'read' API key", async () => {
    h.selectQueue.push([{ id: CAL, calendar_type: 'team', owner_user_id: null }]);
    const res = await mint({ id: VIEWER, org_id: ORG, role: 'member', is_superuser: false, api_key_scope: 'read' });
    expect(res.statusCode).toBe(403);
    expect(h.inserted).toEqual([]);
  });
});
