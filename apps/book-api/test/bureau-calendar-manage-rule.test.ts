import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// The bureau calendar of room bookings is shared for reading and written by
// Bureau. Its owner_user_id is whoever booked a room first in the org, which
// grants nothing (calendar.service.ts isBureauCalendar):
//   - listCalendars still gives a member a personal default calendar when
//     the only calendar they can see, or own, is the bureau one;
//   - only an org admin or owner may change or delete it, or point a feed
//     connection at it, and the refusal sends the user to Bureau.
//
// The db mock answers each select from a small in-memory table, honoring
// the predicates the services send (id, org, owner, calendar_type, and the
// visibility rule's owner-or-shared-type group). Like a database, it
// returns only the fields a select names, so a select that leaves out
// calendar_type reads a row without it.

const ORG = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const BOOKER = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const MEMBER = '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f';
const BUREAU = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const PERSONAL = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
const CONN = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';

type CalRow = {
  id: string;
  organization_id: string;
  owner_user_id: string | null;
  calendar_type: string;
  name: string;
  is_default: boolean;
};

const h = vi.hoisted(() => ({
  calendars: [] as CalRow[],
  connection: null as null | Record<string, unknown>,
  standing: null as null | Record<string, unknown>,
  inserted: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  deletes: 0,
}));

const dialect = new PgDialect();

vi.mock('../src/db/index.js', () => {
  function rowsFor(where: unknown): Array<Record<string, unknown>> {
    if (!where) return [];
    const rendered = dialect.sqlToQuery(where as never);
    let sql = rendered.sql;
    const params = rendered.params;
    if (sql.includes('"book_external_connections"."id"')) return h.connection ? [h.connection] : [];
    if (!sql.includes('"book_calendars"')) return [];

    // The visibility rule: the viewer's own calendars, or a shared type.
    let viewer: unknown;
    let sharedTypes: unknown[] | undefined;
    const group =
      /\("book_calendars"\."owner_user_id" = \$(\d+)((?: or "book_calendars"\."calendar_type" = \$\d+)+)\)/.exec(sql);
    if (group) {
      viewer = params[Number(group[1]) - 1];
      sharedTypes = [...(group[2] ?? '').matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
      sql = sql.replace(group[0], '');
    }
    const param = (re: RegExp) => {
      const m = re.exec(sql);
      return m ? params[Number(m[1]) - 1] : undefined;
    };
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
      .filter(
        (c) => !sharedTypes || c.owner_user_id === viewer || sharedTypes.includes(c.calendar_type),
      )
      .sort((a, b) => Number(b.is_default) - Number(a.is_default));
  }
  function answer(fields: Record<string, unknown> | undefined, where: unknown): unknown[] {
    if (fields && 'membership_id' in fields) return h.standing ? [h.standing] : [];
    const rows = rowsFor(where);
    if (!fields) return rows;
    // Only the selected fields, as a database returns them.
    return rows.map((r) => Object.fromEntries(Object.keys(fields).map((k) => [k, r[k]])));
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
          const row = { id: `new-${h.inserted.length}`, ...v };
          if ('calendar_type' in v) h.calendars.push(row as unknown as CalRow);
          const returning = async () => [row];
          return Object.assign(Promise.resolve(undefined), {
            returning,
            onConflictDoNothing: () => ({ returning }),
          });
        },
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          h.updates.push(v);
          const where = () =>
            Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: 'updated', ...v }] });
          return { where };
        },
      }),
      delete: () => ({
        where: () => {
          h.deletes += 1;
          return Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: 'deleted' }] });
        },
      }),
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

import { listCalendars, updateCalendar, deleteCalendar } from '../src/services/calendar.service.js';
import { createEvent } from '../src/services/event.service.js';
import { createIcsConnection, syncConnection } from '../src/services/external-sync.service.js';

const bureauCal = (): CalRow => ({
  id: BUREAU,
  organization_id: ORG,
  owner_user_id: BOOKER,
  calendar_type: 'bureau',
  name: 'Bureau Bookings',
  is_default: false,
});

const refusal = { statusCode: 403, message: expect.stringMatching(/managed in Bureau/) };
const calendarInserts = () => h.inserted.filter((v) => 'calendar_type' in v);

beforeEach(() => {
  h.calendars = [bureauCal()];
  h.connection = null;
  h.standing = null;
  h.inserted.length = 0;
  h.updates.length = 0;
  h.deletes = 0;
});

describe('listCalendars and the bureau calendar', () => {
  it('gives a member who can see only the bureau calendar a personal default calendar they can add events to, once', async () => {
    const { data } = await listCalendars({ organization_id: ORG, user_id: MEMBER });
    const own = data.find((c) => c.owner_user_id === MEMBER);
    expect(own).toMatchObject({ calendar_type: 'personal', is_default: true });
    expect(data.map((c) => c.id)).toContain(BUREAU);
    const ownId = own?.id as string;

    await createEvent(
      { calendar_id: ownId, title: 'Sync', start_at: '2027-01-05T14:00:00Z', end_at: '2027-01-05T15:00:00Z' },
      ORG,
      MEMBER,
    );
    expect(h.inserted.filter((v) => v.title === 'Sync' && v.calendar_id === ownId)).toHaveLength(1);

    await listCalendars({ organization_id: ORG, user_id: MEMBER });
    expect(calendarInserts()).toHaveLength(1);
  });

  it("gives the member whose booking created the bureau calendar row a personal default calendar too", async () => {
    const { data } = await listCalendars({ organization_id: ORG, user_id: BOOKER });
    expect(data.filter((c) => c.owner_user_id === BOOKER).map((c) => c.calendar_type).sort()).toEqual([
      'bureau',
      'personal',
    ]);
    expect(calendarInserts()).toHaveLength(1);
  });

  it('creates nothing for a list filtered to one type when the user already owns a personal calendar', async () => {
    h.calendars.push({ ...bureauCal(), id: PERSONAL, owner_user_id: MEMBER, calendar_type: 'personal', is_default: true });
    const { data } = await listCalendars({ organization_id: ORG, user_id: MEMBER, calendar_type: 'team' });
    expect(data).toEqual([]);
    expect(calendarInserts()).toHaveLength(0);
  });
});

describe('managing the bureau calendar', () => {
  const booker = { id: BOOKER, canManageAny: false };
  const admin = { id: MEMBER, canManageAny: true };

  it("refuses its row owner, a non-admin, changing or deleting it, with the Bureau message, and lets an org admin", async () => {
    await expect(updateCalendar(BUREAU, ORG, { name: 'Mine' }, booker)).rejects.toMatchObject(refusal);
    await expect(deleteCalendar(BUREAU, ORG, booker)).rejects.toMatchObject(refusal);
    expect(h.updates).toEqual([]);
    expect(h.deletes).toBe(0);

    await updateCalendar(BUREAU, ORG, { name: 'Rooms' }, admin);
    await deleteCalendar(BUREAU, ORG, admin);
    expect(h.updates).toHaveLength(1);
    expect(h.deletes).toBe(1);
  });

  it("refuses its row owner, a non-admin, pointing a feed connection at it, with the Bureau message, and lets an org admin", async () => {
    const feed = { feed_url: 'https://calendar.example.org/a.ics', calendar_id: BUREAU };
    await expect(createIcsConnection(BOOKER, ORG, feed, false)).rejects.toMatchObject(refusal);
    expect(h.inserted).toEqual([]);

    await createIcsConnection(MEMBER, ORG, feed, true);
    expect(h.inserted).toHaveLength(1);
  });

  it("re-pins a feed its row owner, a non-admin, pointed at it before the rule, off it at the next sync", async () => {
    h.connection = {
      id: CONN,
      user_id: BOOKER,
      provider: 'ics',
      name: 'My feed',
      calendar_id: BUREAU,
      feed_url: 'https://calendar.example.org/a.ics',
      access_token: null,
      refresh_token: null,
      external_calendar_id: 'calendar.example.org',
      sync_direction: 'inbound',
    };
    h.standing = { is_active: true, is_superuser: false, membership_id: 'm', role: 'member' };

    await syncConnection(CONN);
    const mirrors = h.inserted.filter((v) => 'title' in v && 'start_at' in v && 'calendar_id' in v);
    expect(mirrors).toHaveLength(1);
    expect(mirrors[0]?.calendar_id).not.toBe(BUREAU);
    expect(h.updates.filter((v) => 'calendar_id' in v).map((v) => v.calendar_id)).not.toContain(BUREAU);
  });
});
