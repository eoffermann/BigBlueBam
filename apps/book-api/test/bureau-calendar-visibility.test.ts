import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// The org-wide 'bureau' calendar holds every Bureau room booking
// (routes/internal.routes.ts resolveBureauCalendarId), and the whole team
// follows it. Like a team calendar it is shared with the org: a member who
// did not organize a booking still sees it in the bureau calendar's events,
// in the event detail, on the timeline and in an iCal feed of the bureau
// calendar. A guest is refused all of these by the routes' org-viewer floor.
//
// The real routes and services run here. The database stand-in answers an
// event query with the booking only when the query's visibility condition
// admits a bureau calendar the caller does not own, and the caller neither
// created nor attends the booking, so the answer comes from the shared
// calendar types alone.

const ORG = '71717171-7171-4717-8717-717171717171';
const MEMBER = '72727272-7272-4727-8727-727272727272';
const ORGANIZER = '73737373-7373-4737-8737-737373737373';
const BUREAU_CAL = '74747474-7474-4747-8747-747474747474';
const BOOKING = '75757575-7575-4757-8757-757575757575';
const START = '2026-01-05T00:00:00.000Z';
const END = '2026-01-12T00:00:00.000Z';
const TOKEN = 'bureau-feed-token';

const h = vi.hoisted(() => ({
  answer: (_table: unknown, _where: unknown, _fields: unknown): unknown[] => [],
  queried: 0,
}));

vi.mock('../src/db/index.js', () => {
  function chain(fields: unknown) {
    let table: unknown;
    let where: unknown;
    const obj: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'limit', 'offset']) obj[m] = () => obj;
    obj.from = (t: unknown) => {
      table = t;
      return obj;
    };
    obj.where = (w: unknown) => {
      where = w;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) => {
      h.queried += 1;
      return Promise.resolve(h.answer(table, where, fields)).then(resolve, reject);
    };
    return obj;
  }
  return {
    db: {
      select: (fields?: unknown) => chain(fields),
      insert: () => ({
        values: (v: Record<string, unknown>) => ({ returning: async () => [{ id: 'token-row', ...v }] }),
      }),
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
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  enrichEvent: vi.fn(async () => null),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));

import eventRoutes from '../src/routes/events.routes.js';
import timelineRoutes from '../src/routes/timeline.routes.js';
import icalRoutes from '../src/routes/ical.routes.js';
import { bookCalendars, bookEventAttendees, bookEvents, bookIcalTokens } from '../src/db/schema/index.js';

const dialect = new PgDialect();

const bureauCalendar = {
  id: BUREAU_CAL,
  organization_id: ORG,
  owner_user_id: ORGANIZER,
  calendar_type: 'bureau',
  name: 'Bureau Bookings',
  timezone: 'UTC',
};

const booking = {
  id: BOOKING,
  calendar_id: BUREAU_CAL,
  organization_id: ORG,
  title: 'Lagoon Room: Rescue Planning',
  description: null,
  location: null,
  start_at: new Date('2026-01-06T15:00:00.000Z'),
  end_at: new Date('2026-01-06T16:00:00.000Z'),
  all_day: false,
  status: 'confirmed',
  created_by: ORGANIZER,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  updated_at: new Date('2026-01-01T00:00:00.000Z'),
};

/**
 * Whether an event query's condition admits a calendar of `type` that the
 * caller does not own: the calendar sub-select compares calendar_type with
 * that value, directly or in a list.
 */
function admitsCalendarType(where: unknown, type: string): boolean {
  const { sql, params } = dialect.sqlToQuery(where as SQL);
  for (const m of sql.matchAll(/"book_calendars"\."calendar_type" = \$(\d+)/g)) {
    if (params[Number(m[1]) - 1] === type) return true;
  }
  for (const m of sql.matchAll(/"book_calendars"\."calendar_type" in \(([^)]*)\)/g)) {
    const idx = [...m[1]!.matchAll(/\$(\d+)/g)].map((x) => Number(x[1]));
    if (idx.some((i) => params[i - 1] === type)) return true;
  }
  return false;
}

function answer(table: unknown, where: unknown, fields: unknown): unknown[] {
  if (table === bookEvents) {
    const rendered = where ? dialect.sqlToQuery(where as SQL).sql : '';
    // The iCal feed reads a calendar's events by calendar id once the
    // token's calendar has passed the visibility rule.
    const visible = rendered.includes('"book_calendars"') ? admitsCalendarType(where, 'bureau') : true;
    if (fields && typeof fields === 'object' && 'count' in fields) return [{ count: visible ? 1 : 0 }];
    return visible ? [booking] : [];
  }
  if (table === bookEventAttendees) return [];
  if (table === bookCalendars) return [bureauCalendar];
  if (table === bookIcalTokens) return [{ id: 'token-row', calendar_id: BUREAU_CAL, user_id: MEMBER, token: TOKEN }];
  // memberStanding: the member's org membership.
  return [{ is_active: true, is_superuser: false, membership_id: 'membership', role: 'member' }];
}

// Role defaults for the read ids (Viewer and up; not Guest).
const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'];
const READ_IDS = new Set(['book.event.list', 'book.event.get', 'book.timeline.list']);
let currentRole = 'member';

const realFetch = globalThis.fetch;

describe('the bureau calendar is shared with the org', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id?: string };
      if (!body.permission_id) return new Response('{}', { status: 404 });
      const allow = READ_IDS.has(body.permission_id) && RANK.indexOf(currentRole) >= RANK.indexOf('viewer');
      return new Response(JSON.stringify({ data: { decision: allow ? 'allow' : 'deny' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: MEMBER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode: 'on',
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      selfCheck: false,
      getCaller: (r) => ({ user_id: (r as unknown as { user: { id: string } }).user?.id ?? null, org_id: ORG }),
    });
    for (const routes of [eventRoutes, timelineRoutes, icalRoutes]) await app.register(routes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    h.answer = answer;
    h.queried = 0;
    currentRole = 'member';
  });

  it("a member who did not organize a booking sees it in the bureau calendar's events and timeline, and a guest does not", async () => {
    const list = await app.inject({ method: 'GET', url: `/events?calendar_ids=${BUREAU_CAL}` });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data.map((e: { id: string }) => e.id)).toEqual([BOOKING]);
    expect(list.json().total).toBe(1);

    const detail = await app.inject({ method: 'GET', url: `/events/${BOOKING}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data.id).toBe(BOOKING);

    const timeline = await app.inject({ method: 'GET', url: `/timeline?start_date=${START}&end_date=${END}` });
    expect(timeline.statusCode, timeline.body).toBe(200);
    expect(timeline.json().data.filter((i: { source: string }) => i.source === 'book').map((i: { id: string }) => i.id)).toEqual([
      BOOKING,
    ]);

    currentRole = 'guest';
    h.queried = 0;
    for (const url of [`/events?calendar_ids=${BUREAU_CAL}`, `/events/${BOOKING}`, `/timeline?start_date=${START}&end_date=${END}`]) {
      const refused = await app.inject({ method: 'GET', url });
      expect(refused.statusCode, url).toBe(403);
    }
    expect(h.queried).toBe(0);
  });

  it('a member may mint an iCal feed of the bureau calendar, which serves the booking, and a guest may not mint one', async () => {
    const minted = await app.inject({ method: 'POST', url: `/calendars/${BUREAU_CAL}/ical` });
    expect(minted.statusCode, minted.body).toBe(201);
    expect(minted.json().data).toMatchObject({ calendar_id: BUREAU_CAL, user_id: MEMBER });

    const feed = await app.inject({ method: 'GET', url: `/calendars/${BUREAU_CAL}/ical?token=${TOKEN}` });
    expect(feed.statusCode, feed.body).toBe(200);
    expect(feed.body).toContain('SUMMARY:Lagoon Room: Rescue Planning');

    currentRole = 'guest';
    const refused = await app.inject({ method: 'POST', url: `/calendars/${BUREAU_CAL}/ical` });
    expect(refused.statusCode).toBe(403);
  });
});
