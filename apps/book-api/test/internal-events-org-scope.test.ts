import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// The internal event cancel and get routes take the org the calling
// service acts for (cancel: body `org_id`, get: query `org_id`) and look
// the event up within that org, on that org's bureau calendar. An event in
// another org, or on any other calendar of the same org, reads as 404 and
// is left unchanged.
//
// The database stand-in holds one event and two calendars of the org (its
// bureau calendar and a member's personal calendar). It evaluates each
// query's id and organization_id equality predicates against the event,
// and its "calendar_id in (select ... from book_calendars where ...)"
// predicate against the calendars, so a lookup that omits a predicate
// still finds the row.

const SECRET = 's'.repeat(40);
const ORG = '81818181-8181-4818-8818-818181818181';
const OTHER_ORG = '82828282-8282-4828-8828-828282828282';
const EVENT = '83838383-8383-4838-8838-838383838383';
const CAL = '84848484-8484-4848-8848-848484848484';
const PERSONAL_CAL = '85858585-8585-4858-8858-858585858585';

const calendars: Record<string, unknown>[] = [
  { id: CAL, organization_id: ORG, calendar_type: 'bureau' },
  { id: PERSONAL_CAL, organization_id: ORG, calendar_type: 'personal' },
];

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  selects: [] as unknown[],
  updates: [] as { set: Record<string, unknown>; where: unknown }[],
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
    PUBLIC_URL: 'http://localhost',
  },
}));
vi.mock('../src/services/external-sync.service.js', () => ({
  syncDueConnections: vi.fn(async () => ({})),
}));

const dialect = new PgDialect();

/** Equality predicates of a where clause, keyed by column. */
function equalities(where: unknown): Record<string, unknown> {
  const { sql, params } = dialect.sqlToQuery(where as SQL);
  const out: Record<string, unknown> = {};
  for (const m of sql.matchAll(/"book_events"\."(\w+)" = \$(\d+)/g)) {
    out[m[1] ?? ''] = params[Number(m[2]) - 1];
  }
  return out;
}

/**
 * The calendar ids a "calendar_id in (select ... from book_calendars
 * where ...)" predicate admits, or null when the query has no such
 * predicate.
 */
function admittedCalendars(where: unknown): string[] | null {
  const { sql, params } = dialect.sqlToQuery(where as SQL);
  const sub = sql.match(/"book_events"\."calendar_id" in \(select (.*?)\)/);
  if (!sub) return null;
  const eqs: Record<string, unknown> = {};
  for (const m of (sub[1] ?? '').matchAll(/"book_calendars"\."(\w+)" = \$(\d+)/g)) {
    eqs[m[1] ?? ''] = params[Number(m[2]) - 1];
  }
  return calendars
    .filter((c) => Object.entries(eqs).every(([col, val]) => c[col] === val))
    .map((c) => String(c.id));
}

function matches(where: unknown): boolean {
  const eqs = equalities(where);
  if (!Object.entries(eqs).every(([col, val]) => h.row[col] === val)) return false;
  const admitted = admittedCalendars(where);
  return admitted === null || admitted.includes(String(h.row.calendar_id));
}

vi.mock('../src/db/index.js', () => {
  function selectChain(fields: Record<string, unknown> | undefined) {
    let where: unknown;
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'limit', 'orderBy']) obj[m] = () => obj;
    obj.where = (w: unknown) => {
      where = w;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void) => {
      h.selects.push(where);
      if (!matches(where)) return Promise.resolve([]).then(resolve);
      const picked: Record<string, unknown> = {};
      for (const k of Object.keys(fields ?? h.row)) picked[k] = h.row[k];
      return Promise.resolve([picked]).then(resolve);
    };
    return obj;
  }
  return {
    db: {
      select: (fields?: Record<string, unknown>) => selectChain(fields),
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: (where: unknown) => ({
            returning: async () => {
              h.updates.push({ set, where });
              if (!matches(where)) return [];
              Object.assign(h.row, set);
              return [{ id: h.row.id, status: h.row.status }];
            },
          }),
        }),
      }),
    },
    connection: { end: vi.fn() },
  };
});

import internalRoutes from '../src/routes/internal.routes.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(internalRoutes, { prefix: '/v1' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  h.selects = [];
  h.updates = [];
  h.row = {
    id: EVENT,
    organization_id: ORG,
    calendar_id: CAL,
    title: 'Lagoon Room: Rescue Planning',
    status: 'confirmed',
    start_at: '2026-01-06T15:00:00.000Z',
    end_at: '2026-01-06T16:00:00.000Z',
    meeting_url: null,
  };
});

const headers = { 'x-internal-service-secret': SECRET };

function cancel(body: unknown) {
  return app.inject({
    method: 'POST',
    url: `/v1/internal/events/${EVENT}/cancel`,
    headers,
    payload: body as Record<string, unknown>,
  });
}

describe('internal event cancel org scope', () => {
  it('cancels the event when the org matches, scoping lookup and update by org', async () => {
    const res = await cancel({ org_id: ORG });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ id: EVENT, status: 'cancelled' });
    expect(h.row.status).toBe('cancelled');
    expect(equalities(h.selects[0])).toEqual({ id: EVENT, organization_id: ORG });
    expect(h.updates).toHaveLength(1);
    expect(equalities(h.updates[0]?.where)).toEqual({ id: EVENT, organization_id: ORG });
  });

  it('returns 404 and leaves the event unchanged for another org', async () => {
    const res = await cancel({ org_id: OTHER_ORG });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(h.row.status).toBe('confirmed');
    expect(h.updates).toHaveLength(0);
  });

  it('returns 400 without an org id and leaves the event unchanged', async () => {
    const res = await cancel({});
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(h.row.status).toBe('confirmed');
    expect(h.updates).toHaveLength(0);
  });

  it('returns 400 for an org id that is not a uuid', async () => {
    const res = await cancel({ org_id: 'not-a-uuid' });
    expect(res.statusCode).toBe(400);
    expect(h.updates).toHaveLength(0);
  });
});

describe('internal event get org scope', () => {
  it('returns the event when the org matches, scoping the lookup by org', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/internal/events/${EVENT}?org_id=${ORG}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(EVENT);
    expect(res.json().data.organization_id).toBe(ORG);
    expect(equalities(h.selects[0])).toEqual({ id: EVENT, organization_id: ORG });
  });

  it('returns 404 for another org', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/internal/events/${EVENT}?org_id=${OTHER_ORG}`,
      headers,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 400 without an org id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/internal/events/${EVENT}`,
      headers,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('internal event routes bureau calendar scope', () => {
  it('cancels an event on the org bureau calendar, limiting lookup and update to it', async () => {
    const res = await cancel({ org_id: ORG });
    expect(res.statusCode).toBe(200);
    expect(h.row.status).toBe('cancelled');
    expect(admittedCalendars(h.selects[0])).toEqual([CAL]);
    expect(admittedCalendars(h.updates[0]?.where)).toEqual([CAL]);
  });

  it('returns 404 and leaves a same-org event on a personal calendar unchanged', async () => {
    h.row.calendar_id = PERSONAL_CAL;
    const res = await cancel({ org_id: ORG });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(h.row.status).toBe('confirmed');
    expect(h.updates).toHaveLength(0);
  });

  it('gets an event on the org bureau calendar, limiting the lookup to it', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/internal/events/${EVENT}?org_id=${ORG}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.calendar_id).toBe(CAL);
    expect(admittedCalendars(h.selects[0])).toEqual([CAL]);
  });

  it('returns 404 on get for a same-org event on a personal calendar', async () => {
    h.row.calendar_id = PERSONAL_CAL;
    const res = await app.inject({
      method: 'GET',
      url: `/v1/internal/events/${EVENT}?org_id=${ORG}`,
      headers,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });
});

// PATCH /internal/events/:id is how a Bureau reschedule or retitle reaches
// the Book event: the same secret, org and bureau-calendar gate as cancel.
describe('internal event update', () => {
  function update(body: unknown, secret = SECRET) {
    return app.inject({
      method: 'PATCH',
      url: `/v1/internal/events/${EVENT}`,
      headers: { 'x-internal-service-secret': secret },
      payload: body as Record<string, unknown>,
    });
  }

  it('updates the title and window of an event on the org bureau calendar, limiting lookup and update to it', async () => {
    const res = await update({
      org_id: ORG,
      title: 'Lagoon Room: Raft Review',
      starts_at: '2026-01-06T17:00:00.000Z',
      ends_at: '2026-01-06T18:30:00.000Z',
    });
    expect(res.statusCode).toBe(200);
    expect(h.row.title).toBe('Lagoon Room: Raft Review');
    expect(h.row.start_at).toEqual(new Date('2026-01-06T17:00:00.000Z'));
    expect(h.row.end_at).toEqual(new Date('2026-01-06T18:30:00.000Z'));
    expect(h.row.status).toBe('confirmed');
    expect(equalities(h.selects[0])).toEqual({ id: EVENT, organization_id: ORG });
    expect(admittedCalendars(h.selects[0])).toEqual([CAL]);
    expect(h.updates).toHaveLength(1);
    expect(equalities(h.updates[0]?.where)).toEqual({ id: EVENT, organization_id: ORG });
    expect(admittedCalendars(h.updates[0]?.where)).toEqual([CAL]);
  });

  it('changes only the fields it is given', async () => {
    const res = await update({ org_id: ORG, ends_at: '2026-01-06T16:45:00.000Z' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(h.updates[0]?.set ?? {}).sort()).toEqual(['end_at', 'updated_at']);
    expect(h.row.title).toBe('Lagoon Room: Rescue Planning');
    expect(h.row.start_at).toBe('2026-01-06T15:00:00.000Z');
  });

  it('returns 404 and leaves the event unchanged for another org', async () => {
    const res = await update({ org_id: OTHER_ORG, title: 'Changed' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(h.row.title).toBe('Lagoon Room: Rescue Planning');
    expect(h.updates).toHaveLength(0);
  });

  it('returns 404 and leaves a same-org event on a personal calendar unchanged', async () => {
    h.row.calendar_id = PERSONAL_CAL;
    const res = await update({ org_id: ORG, starts_at: '2026-01-06T14:00:00.000Z' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(h.row.start_at).toBe('2026-01-06T15:00:00.000Z');
    expect(h.updates).toHaveLength(0);
  });

  it('returns 409 and leaves a cancelled event as it is', async () => {
    h.row.status = 'cancelled';
    const res = await update({ org_id: ORG, title: 'Changed' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('EVENT_CANCELLED');
    expect(h.updates).toHaveLength(0);
  });

  it('returns 400 for a window that ends before it starts, judged against the stored time', async () => {
    const res = await update({ org_id: ORG, ends_at: '2026-01-06T14:00:00.000Z' });
    expect(res.statusCode).toBe(400);
    expect(h.updates).toHaveLength(0);
  });

  it('returns 400 without an org id, or with nothing to change', async () => {
    expect((await update({ title: 'Changed' })).statusCode).toBe(400);
    expect((await update({ org_id: ORG })).statusCode).toBe(400);
    expect(h.updates).toHaveLength(0);
  });

  it('returns 401 without the internal secret', async () => {
    const res = await update({ org_id: ORG, title: 'Changed' }, 'w'.repeat(40));
    expect(res.statusCode).toBe(401);
    expect(h.updates).toHaveLength(0);
  });
});
