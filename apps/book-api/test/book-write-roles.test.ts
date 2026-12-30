import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Viewers and guests are read-only in Book: they cannot create, change or
// delete calendars, booking pages or events (they can still RSVP, set their
// own working hours and connect their own external calendars). A calendar
// or booking page belongs to its owner: only the owner or an org admin or
// owner can change or delete it.

const ORG = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const CALLER = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
const OTHER = 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3';
const CAL = 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4';
const PAGE = 'b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b5';
const EVENT = 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6';

const { calSvc, pageSvc, eventSvc, mockSelect, mockUpdate, mockDelete } = vi.hoisted(() => {
  const event = {
    id: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
    calendar_id: 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4',
    title: 'Sync',
    start_at: new Date(),
    end_at: new Date(),
  };
  return {
    calSvc: {
      createCalendar: vi.fn(async () => ({ id: 'c' })),
      updateCalendar: vi.fn(async () => ({ id: 'c' })),
      deleteCalendar: vi.fn(async () => ({ id: 'c' })),
    },
    pageSvc: {
      createBookingPage: vi.fn(async () => ({ id: 'p' })),
      updateBookingPage: vi.fn(async () => ({ id: 'p' })),
      deleteBookingPage: vi.fn(async () => ({ id: 'p' })),
    },
    eventSvc: {
      createEvent: vi.fn(async () => event),
      updateEvent: vi.fn(async () => event),
      deleteEvent: vi.fn(async () => event),
      getEvent: vi.fn(async () => ({ ...event, attendees: [] })),
    },
    mockSelect: vi.fn(),
    mockUpdate: vi.fn(),
    mockDelete: vi.fn(),
  };
});

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' },
}));
vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: mockDelete },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

describe('Book write routes check the org role', () => {
  let app: FastifyInstance;
  let currentRole = 'viewer';

  beforeAll(async () => {
    vi.doMock('../src/services/calendar.service.js', () => calSvc);
    vi.doMock('../src/services/booking-page.service.js', () => pageSvc);
    vi.doMock('../src/services/event.service.js', () => eventSvc);
    vi.doMock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
    vi.doMock('../src/lib/bolt-enrich.js', () => ({
      enrichEvent: vi.fn(async () => null),
      loadActor: vi.fn(async () => null),
      loadOrg: vi.fn(async () => null),
    }));
    const calendarRoutes = (await import('../src/routes/calendars.routes.js')).default;
    const pageRoutes = (await import('../src/routes/booking-pages.routes.js')).default;
    const eventRoutes = (await import('../src/routes/events.routes.js')).default;
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(calendarRoutes);
    await app.register(pageRoutes);
    await app.register(eventRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    vi.doUnmock('../src/services/calendar.service.js');
    vi.doUnmock('../src/services/booking-page.service.js');
    vi.doUnmock('../src/services/event.service.js');
  });
  beforeEach(() => vi.clearAllMocks());

  const start = new Date(Date.now() + 86400000).toISOString();
  const end = new Date(Date.now() + 90000000).toISOString();
  const steps: Array<{
    method: 'POST' | 'PATCH' | 'DELETE';
    url: string;
    body?: Record<string, unknown>;
    fn: ReturnType<typeof vi.fn>;
  }> = [
    { method: 'POST', url: '/calendars', body: { name: 'Team' }, fn: calSvc.createCalendar },
    { method: 'PATCH', url: `/calendars/${CAL}`, body: { name: 'Renamed' }, fn: calSvc.updateCalendar },
    { method: 'DELETE', url: `/calendars/${CAL}`, fn: calSvc.deleteCalendar },
    {
      method: 'POST',
      url: '/booking-pages',
      body: { slug: 'intro-call', title: 'Intro call' },
      fn: pageSvc.createBookingPage,
    },
    { method: 'PATCH', url: `/booking-pages/${PAGE}`, body: { title: 'Intro' }, fn: pageSvc.updateBookingPage },
    { method: 'DELETE', url: `/booking-pages/${PAGE}`, fn: pageSvc.deleteBookingPage },
    {
      method: 'POST',
      url: '/events',
      body: { calendar_id: CAL, title: 'Sync', start_at: start, end_at: end },
      fn: eventSvc.createEvent,
    },
    { method: 'PATCH', url: `/events/${EVENT}`, body: { title: 'Sync 2' }, fn: eventSvc.updateEvent },
    { method: 'DELETE', url: `/events/${EVENT}`, fn: eventSvc.deleteEvent },
  ];

  for (const step of steps) {
    const label = `${step.method} ${step.url.replace(CAL, ':id').replace(PAGE, ':id').replace(EVENT, ':id')}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
        expect(res.statusCode).toBe(403);
        expect(step.fn).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.fn).toHaveBeenCalledTimes(1);
    });
  }

  it('passes the caller to the calendar and booking-page services with their standing', async () => {
    currentRole = 'member';
    await app.inject({ method: 'DELETE', url: `/calendars/${CAL}` });
    expect(calSvc.deleteCalendar).toHaveBeenCalledWith(CAL, ORG, { id: CALLER, canManageAny: false });
    await app.inject({ method: 'PATCH', url: `/booking-pages/${PAGE}`, payload: { title: 'x' } });
    expect(pageSvc.updateBookingPage).toHaveBeenCalledWith(PAGE, ORG, { title: 'x' }, { id: CALLER, canManageAny: false });

    const newEvent = { calendar_id: CAL, title: 'Sync', start_at: start, end_at: end };
    await app.inject({ method: 'POST', url: '/events', payload: newEvent });
    expect(eventSvc.createEvent).toHaveBeenLastCalledWith(newEvent, ORG, CALLER, false);

    currentRole = 'admin';
    await app.inject({ method: 'POST', url: '/events', payload: newEvent });
    expect(eventSvc.createEvent).toHaveBeenLastCalledWith(newEvent, ORG, CALLER, true);
    await app.inject({ method: 'PATCH', url: `/calendars/${CAL}`, payload: { name: 'y' } });
    expect(calSvc.updateCalendar).toHaveBeenCalledWith(CAL, ORG, { name: 'y' }, { id: CALLER, canManageAny: true });
    await app.inject({ method: 'DELETE', url: `/booking-pages/${PAGE}` });
    expect(pageSvc.deleteBookingPage).toHaveBeenCalledWith(PAGE, ORG, { id: CALLER, canManageAny: true });
  });

  it('passes the caller standing to event update and cancel', async () => {
    currentRole = 'member';
    await app.inject({ method: 'PATCH', url: `/events/${EVENT}`, payload: { title: 'x' } });
    expect(eventSvc.updateEvent).toHaveBeenLastCalledWith(EVENT, ORG, CALLER, { title: 'x' }, false);
    await app.inject({ method: 'DELETE', url: `/events/${EVENT}` });
    expect(eventSvc.deleteEvent).toHaveBeenLastCalledWith(EVENT, ORG, CALLER, false);

    currentRole = 'admin';
    await app.inject({ method: 'PATCH', url: `/events/${EVENT}`, payload: { title: 'y' } });
    expect(eventSvc.updateEvent).toHaveBeenLastCalledWith(EVENT, ORG, CALLER, { title: 'y' }, true);
    await app.inject({ method: 'DELETE', url: `/events/${EVENT}` });
    expect(eventSvc.deleteEvent).toHaveBeenLastCalledWith(EVENT, ORG, CALLER, true);
  });
});

describe('calendar and booking-page services check the owner', () => {
  function chain(rows: unknown[]) {
    const obj: any = {};
    for (const m of ['from', 'where', 'set']) obj[m] = vi.fn(() => obj);
    obj.limit = vi.fn(async () => rows);
    obj.returning = vi.fn(async () => rows);
    return obj;
  }

  const calendar = (owner: string) => ({ id: CAL, organization_id: ORG, owner_user_id: owner, is_default: false });
  const page = (owner: string) => ({ id: PAGE, organization_id: ORG, owner_user_id: owner });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses a member changing or deleting someone else's calendar", async () => {
    mockSelect.mockImplementation(() => chain([calendar(OTHER)]));
    const svc = await vi.importActual<typeof import('../src/services/calendar.service.js')>(
      '../src/services/calendar.service.js',
    );
    const member = { id: CALLER, canManageAny: false };
    await expect(svc.updateCalendar(CAL, ORG, { name: 'x' }, member)).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.deleteCalendar(CAL, ORG, member)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('lets the owner, or an org admin, change and delete a calendar', async () => {
    mockUpdate.mockImplementation(() => chain([calendar(CALLER)]));
    mockDelete.mockImplementation(() => chain([{ id: CAL }]));
    const svc = await vi.importActual<typeof import('../src/services/calendar.service.js')>(
      '../src/services/calendar.service.js',
    );
    mockSelect.mockImplementation(() => chain([calendar(CALLER)]));
    await svc.updateCalendar(CAL, ORG, { name: 'x' }, { id: CALLER, canManageAny: false });
    await svc.deleteCalendar(CAL, ORG, { id: CALLER, canManageAny: false });
    mockSelect.mockImplementation(() => chain([calendar(OTHER)]));
    await svc.deleteCalendar(CAL, ORG, { id: CALLER, canManageAny: true });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledTimes(2);
  });

  it('leaves a calendar with no owner to org admins and owners', async () => {
    mockSelect.mockImplementation(() => chain([{ ...calendar(OTHER), owner_user_id: null }]));
    mockDelete.mockImplementation(() => chain([{ id: CAL }]));
    const svc = await vi.importActual<typeof import('../src/services/calendar.service.js')>(
      '../src/services/calendar.service.js',
    );
    await expect(svc.deleteCalendar(CAL, ORG, { id: CALLER, canManageAny: false })).rejects.toMatchObject({
      statusCode: 403,
    });
    await svc.deleteCalendar(CAL, ORG, { id: CALLER, canManageAny: true });
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });

  it("refuses a member changing or deleting someone else's booking page", async () => {
    mockSelect.mockImplementation(() => chain([page(OTHER)]));
    const svc = await vi.importActual<typeof import('../src/services/booking-page.service.js')>(
      '../src/services/booking-page.service.js',
    );
    const member = { id: CALLER, canManageAny: false };
    await expect(svc.updateBookingPage(PAGE, ORG, { title: 'x' }, member)).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.deleteBookingPage(PAGE, ORG, member)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('lets the owner, or an org admin, change and delete a booking page', async () => {
    mockUpdate.mockImplementation(() => chain([page(CALLER)]));
    mockDelete.mockImplementation(() => chain([{ id: PAGE }]));
    const svc = await vi.importActual<typeof import('../src/services/booking-page.service.js')>(
      '../src/services/booking-page.service.js',
    );
    mockSelect.mockImplementation(() => chain([page(CALLER)]));
    await svc.updateBookingPage(PAGE, ORG, { title: 'x' }, { id: CALLER, canManageAny: false });
    mockSelect.mockImplementation(() => chain([page(OTHER)]));
    await svc.deleteBookingPage(PAGE, ORG, { id: CALLER, canManageAny: true });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });
});
