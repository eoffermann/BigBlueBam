import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Book read routes enforce the read permission the catalog defines for
// them, so the built-in role defaults decide who reads events, the
// timeline, calendars, availability, working hours, booking pages and
// connections (Owner, Admin, Member, Viewer; not Guest). Minting an iCal
// feed token hands out a calendar's events, so it needs the event read too.
// Public booking pages (/meet/:slug) and the token-served iCal feed are
// public routes outside this check.
//
// Each case runs with the permissions plugin in 'on' mode and in 'warn'
// mode. In 'on' the mocked resolver answers from the role defaults the
// grant migrations seed for each id. In 'warn' requireCan never refuses,
// so the same results hold only because each read also carries an
// org-role gate.

const ORG = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
const CALLER = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
const ID = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3';
const START = '2026-01-01T00:00:00.000Z';
const END = '2026-01-08T00:00:00.000Z';

const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof RANK)[number];
const MODES = ['on', 'warn'] as const;

const DEFAULTS: Record<string, Role> = {
  'book.event.list': 'viewer',
  'book.event.get': 'viewer',
  'book.event.update': 'member',
  'book.event.delete': 'member',
  'book.timeline.list': 'viewer',
  'book.calendar.list': 'viewer',
  'book.availability.get': 'viewer',
  'book.availability_team.list': 'viewer',
  'book.working_hour.list': 'viewer',
  'book.booking_page.list': 'viewer',
  'book.booking_page.get': 'viewer',
  'book.connection.list': 'viewer',
};

const { svc } = vi.hoisted(() => ({
  svc: {
    listEvents: vi.fn(async () => ({ data: [], total: 0, limit: 100, offset: 0 })),
    getEvent: vi.fn(async () => ({ id: 'e', attendees: [] })),
    updateEvent: vi.fn(async () => ({ id: 'e', title: 'Sync' })),
    deleteEvent: vi.fn(async () => ({ id: 'e', title: 'Sync', status: 'cancelled' })),
    getTimeline: vi.fn(async () => ({ data: [] })),
    listCalendars: vi.fn(async () => ({ data: [] })),
    getAvailability: vi.fn(async () => ({ data: [] })),
    getTeamAvailability: vi.fn(async () => ({ data: [] })),
    getWorkingHours: vi.fn(async () => ({ data: [] })),
    listBookingPages: vi.fn(async () => ({ data: [] })),
    getBookingPage: vi.fn(async () => ({ id: 'p' })),
    listConnections: vi.fn(async () => ({ data: [] })),
    generateIcalToken: vi.fn(async () => ({ id: 't' })),
  },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
  },
}));
vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where', 'innerJoin', 'leftJoin', 'limit']) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown[]) => void) => resolve([{ user_id: 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2' }]);
  return { db: chain, connection: { end: vi.fn() } };
});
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
vi.mock('../src/services/event.service.js', () => ({
  listEvents: svc.listEvents,
  getEvent: svc.getEvent,
  updateEvent: svc.updateEvent,
  deleteEvent: svc.deleteEvent,
}));
vi.mock('../src/services/timeline.service.js', () => ({ getTimeline: svc.getTimeline }));
vi.mock('../src/services/calendar.service.js', () => ({ listCalendars: svc.listCalendars }));
vi.mock('../src/services/availability.service.js', () => ({
  getAvailability: svc.getAvailability,
  getTeamAvailability: svc.getTeamAvailability,
  getWorkingHours: svc.getWorkingHours,
}));
vi.mock('../src/services/booking-page.service.js', () => ({
  listBookingPages: svc.listBookingPages,
  getBookingPage: svc.getBookingPage,
}));
vi.mock('../src/services/external-sync.service.js', () => ({ listConnections: svc.listConnections }));
vi.mock('../src/services/ical.service.js', () => ({ generateIcalToken: svc.generateIcalToken }));

import eventRoutes from '../src/routes/events.routes.js';
import timelineRoutes from '../src/routes/timeline.routes.js';
import calendarRoutes from '../src/routes/calendars.routes.js';
import availabilityRoutes from '../src/routes/availability.routes.js';
import bookingPageRoutes from '../src/routes/booking-pages.routes.js';
import connectionRoutes from '../src/routes/connections.routes.js';
import icalRoutes from '../src/routes/ical.routes.js';

let currentRole: Role = 'viewer';
const asked: string[] = [];

const range = `start_date=${START}&end_date=${END}`;
const steps: Array<{
  method: 'GET' | 'POST';
  url: string;
  permission: string;
  fn: ReturnType<typeof vi.fn>;
}> = [
  { method: 'GET', url: '/events', permission: 'book.event.list', fn: svc.listEvents },
  { method: 'GET', url: `/events/${ID}`, permission: 'book.event.get', fn: svc.getEvent },
  { method: 'GET', url: `/timeline?${range}`, permission: 'book.timeline.list', fn: svc.getTimeline },
  { method: 'GET', url: '/calendars', permission: 'book.calendar.list', fn: svc.listCalendars },
  { method: 'GET', url: `/availability/${ID}?${range}`, permission: 'book.availability.get', fn: svc.getAvailability },
  { method: 'GET', url: `/availability/team?user_ids=${CALLER}&${range}`, permission: 'book.availability_team.list', fn: svc.getTeamAvailability },
  { method: 'GET', url: '/working-hours', permission: 'book.working_hour.list', fn: svc.getWorkingHours },
  { method: 'GET', url: '/booking-pages', permission: 'book.booking_page.list', fn: svc.listBookingPages },
  { method: 'GET', url: `/booking-pages/${ID}`, permission: 'book.booking_page.get', fn: svc.getBookingPage },
  { method: 'GET', url: '/connections', permission: 'book.connection.list', fn: svc.listConnections },
  { method: 'POST', url: `/calendars/${ID}/ical`, permission: 'book.event.list', fn: svc.generateIcalToken },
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
  describe(`Book read routes enforce the read permission (${mode} mode)`, () => {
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
      for (const routes of [
        eventRoutes,
        timelineRoutes,
        calendarRoutes,
        availabilityRoutes,
        bookingPageRoutes,
        connectionRoutes,
        icalRoutes,
      ]) {
        await app.register(routes);
      }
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
      const label = `${step.method} ${step.url.split('?')[0]!.replace(ID, ':id')}`;
      const min = DEFAULTS[step.permission]!;
      for (const role of RANK) {
        const allowed = RANK.indexOf(role) >= RANK.indexOf(min);
        it(`${label} by an org ${role} is ${allowed ? 'allowed' : 'refused'}`, async () => {
          currentRole = role;
          const res = await app.inject({ method: step.method, url: step.url });
          if (allowed) {
            expect(asked).toContain(step.permission);
            expect(res.statusCode).toBeLessThan(300);
            expect(step.fn).toHaveBeenCalled();
          } else {
            expect(res.statusCode).toBe(403);
            expect(step.fn).not.toHaveBeenCalled();
          }
        });
      }
    }

    it('lists and loads events and the timeline for the calling user', async () => {
      currentRole = 'member';
      await app.inject({ method: 'GET', url: '/events' });
      expect(svc.listEvents).toHaveBeenCalledWith(expect.objectContaining({ organization_id: ORG, viewer_id: CALLER }));
      await app.inject({ method: 'GET', url: `/events/${ID}` });
      expect(svc.getEvent).toHaveBeenCalledWith(ID, ORG, CALLER);
      await app.inject({ method: 'GET', url: `/timeline?${range}` });
      expect(svc.getTimeline).toHaveBeenCalledWith(ORG, CALLER, START, END, undefined);
    });

    it('updates and cancels events as the calling user, so hidden events stay hidden', async () => {
      currentRole = 'member';
      const patched = await app.inject({ method: 'PATCH', url: `/events/${ID}`, payload: {} });
      expect(patched.statusCode).toBe(200);
      expect(svc.updateEvent).toHaveBeenCalledWith(ID, ORG, CALLER, {}, false);
      const cancelled = await app.inject({ method: 'DELETE', url: `/events/${ID}` });
      expect(cancelled.statusCode).toBe(200);
      expect(svc.deleteEvent).toHaveBeenCalledWith(ID, ORG, CALLER, false);
    });
  });
}
