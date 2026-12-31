import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// A calendar connection never syncs a feed into the bureau calendar of
// room bookings unless its owner is an org admin or owner
// (calendar.service.ts mayManageCalendar). The bureau calendar's
// owner_user_id is whoever booked a room first in the org, so the sync
// engine's fallback to "a calendar the connection's user owns"
// (external-sync.service.ts resolveTargetCalendarId) must not pick it
// either: not for a connection created without a calendar_id, and not when
// a connection pinned to the bureau calendar is re-pinned.
//
// The db mock below answers each select from a small in-memory table and
// honors the predicates the sync engine sends (id, org, owner, and a
// calendar_type exclusion), so the test reads the rows a real database
// would return.

const ORG = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const BOOKER = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const BUREAU = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const PERSONAL = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
const CONN = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';

type CalRow = {
  id: string;
  organization_id: string;
  owner_user_id: string | null;
  calendar_type: string;
  is_default: boolean;
};

const h = vi.hoisted(() => ({
  calendars: [] as CalRow[],
  connection: null as null | Record<string, unknown>,
  standing: null as null | Record<string, unknown>,
  inserted: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
}));

const dialect = new PgDialect();

vi.mock('../src/db/index.js', () => {
  function answer(fields: Record<string, unknown> | undefined, where: unknown): unknown[] {
    if (fields && 'membership_id' in fields) return h.standing ? [h.standing] : [];
    if (!where) return [];
    const { sql, params } = dialect.sqlToQuery(where as never);
    const param = (re: RegExp) => {
      const m = re.exec(sql);
      return m ? params[Number(m[1]) - 1] : undefined;
    };
    if (sql.includes('"book_external_connections"."id"')) return h.connection ? [h.connection] : [];
    if (!sql.includes('"book_calendars"')) return [];
    const id = param(/"book_calendars"\."id" = \$(\d+)/);
    const org = param(/"book_calendars"\."organization_id" = \$(\d+)/);
    const owner = param(/"book_calendars"\."owner_user_id" = \$(\d+)/);
    const notType = param(/"book_calendars"\."calendar_type" <> \$(\d+)/);
    const onlyType = param(/"book_calendars"\."calendar_type" = \$(\d+)/);
    return h.calendars
      .filter((c) => id === undefined || c.id === id)
      .filter((c) => org === undefined || c.organization_id === org)
      .filter((c) => owner === undefined || c.owner_user_id === owner)
      .filter((c) => notType === undefined || c.calendar_type !== notType)
      .filter((c) => onlyType === undefined || c.calendar_type === onlyType)
      .sort((a, b) => Number(b.is_default) - Number(a.is_default));
  }
  function chain(fields?: Record<string, unknown>) {
    let where: unknown;
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'limit']) obj[m] = () => obj;
    obj.where = (w: unknown) => {
      where = w;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(answer(fields, where)).then(resolve, reject);
    return obj;
  }
  return {
    db: {
      select: (fields?: Record<string, unknown>) => chain(fields),
      execute: async () => [{ org_id: ORG }],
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
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' },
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
      fetchEvents: async () => [
        {
          externalId: 'ext-1',
          title: 'Personal dentist appointment',
          description: null,
          location: null,
          startAt: new Date('2027-02-01T10:00:00Z'),
          endAt: new Date('2027-02-01T11:00:00Z'),
          allDay: false,
          status: 'confirmed',
          visibility: 'busy',
        },
      ],
    }),
  };
});

import { syncConnection } from '../src/services/external-sync.service.js';

const bureauCal: CalRow = {
  id: BUREAU,
  organization_id: ORG,
  owner_user_id: BOOKER,
  calendar_type: 'bureau',
  is_default: false,
};

function connection(calendarId: string | null) {
  return {
    id: CONN,
    user_id: BOOKER,
    provider: 'ics',
    name: 'My feed',
    calendar_id: calendarId,
    feed_url: 'https://calendar.example.org/a.ics',
    access_token: null,
    refresh_token: null,
    external_calendar_id: 'calendar.example.org',
    sync_direction: 'inbound',
  };
}

const standing = (role: string) => ({ is_active: true, is_superuser: false, membership_id: 'm', role });
const mirrors = () => h.inserted.filter((v) => 'title' in v && 'start_at' in v && 'calendar_id' in v);
const pins = () => h.updates.filter((v) => 'calendar_id' in v).map((v) => v.calendar_id);

beforeEach(() => {
  h.calendars = [];
  h.connection = null;
  h.standing = null;
  h.inserted.length = 0;
  h.updates.length = 0;
});

describe('a feed connection never syncs into the bureau calendar for a member', () => {
  it("does not pick the bureau calendar for a member whose only owned row is it (they booked a room first), when the connection names no calendar", async () => {
    h.calendars = [bureauCal];
    h.connection = connection(null);
    h.standing = standing('member');

    const result = await syncConnection(CONN);
    expect(result.status).toBe('active');
    expect(mirrors()).toHaveLength(1);
    expect(mirrors()[0]!.calendar_id).not.toBe(BUREAU);
    expect(pins()).not.toContain(BUREAU);
  });

  it('re-pins a member\'s connection that targeted the bureau calendar somewhere other than the bureau calendar', async () => {
    h.calendars = [bureauCal];
    h.connection = connection(BUREAU);
    h.standing = standing('member');

    await syncConnection(CONN);
    expect(mirrors()).toHaveLength(1);
    expect(mirrors()[0]!.calendar_id).not.toBe(BUREAU);
    expect(pins()).not.toContain(BUREAU);
  });

  it("re-pins it onto the member's own personal calendar when they have one", async () => {
    h.calendars = [bureauCal, { ...bureauCal, id: PERSONAL, calendar_type: 'personal' }];
    h.connection = connection(BUREAU);
    h.standing = standing('member');

    await syncConnection(CONN);
    expect(mirrors()[0]!.calendar_id).toBe(PERSONAL);
    expect(pins()).toEqual([PERSONAL]);
  });

  it('keeps an org admin\'s connection on the bureau calendar it targets', async () => {
    h.calendars = [bureauCal];
    h.connection = connection(BUREAU);
    h.standing = standing('admin');

    await syncConnection(CONN);
    expect(mirrors()[0]!.calendar_id).toBe(BUREAU);
    expect(pins()).toEqual([]);
  });
});
