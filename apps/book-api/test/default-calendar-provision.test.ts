import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// listCalendars gives a user a personal default calendar ("My Calendar") on
// their first load when they own no calendar they can add events to.
//   - Two first loads at once make one default calendar: the partial unique
//     index on (organization_id, owner_user_id) WHERE is_default (migration
//     0426) lets one insert land, and the other load reads that row.
//   - The owned-calendar lookup of a type-filtered list leaves the bureau
//     calendar out in its SQL, so owning the bureau row (by booking a room
//     first) does not hide a personal calendar behind its LIMIT 1.
//   - A type-filtered list does not return the calendar it created.
//
// The db stand-in is a small book_calendars table. Each select is answered
// by evaluating the WHERE clause the service sends (id, org, owner,
// calendar_type = / <>, is_default, and the visibility rule's
// owner-or-shared-type group) and its LIMIT. Inserts enforce the 0426
// index: a second default row for the same org and owner raises 23505,
// unless the insert says ON CONFLICT DO NOTHING, which then returns no row.
// Every call yields to the event loop first, so concurrent loads interleave
// the way two requests do.

const ORG = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a';
const USER = '7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b';
const BUREAU = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
const PERSONAL = '7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d';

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
  inserts: 0,
  selectSql: [] as string[],
}));

const dialect = new PgDialect();

vi.mock('../src/db/index.js', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function rowsFor(where: unknown): CalRow[] {
    if (!where) return [...h.calendars];
    const rendered = dialect.sqlToQuery(where as never);
    let sql = rendered.sql;
    h.selectSql.push(sql);
    const params = rendered.params;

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
    const isDefault = param(/"book_calendars"\."is_default" = \$(\d+)/);
    return h.calendars
      .filter((c) => id === undefined || c.id === id)
      .filter((c) => org === undefined || c.organization_id === org)
      .filter((c) => owner === undefined || c.owner_user_id === owner)
      .filter((c) => notType === undefined || c.calendar_type !== notType)
      .filter((c) => onlyType === undefined || c.calendar_type === onlyType)
      .filter((c) => isDefault === undefined || c.is_default === isDefault)
      .filter((c) => !sharedTypes || c.owner_user_id === viewer || sharedTypes.includes(c.calendar_type));
  }

  function chain(fields?: Record<string, unknown>) {
    let where: unknown;
    let limit: number | undefined;
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'orderBy']) obj[m] = () => obj;
    obj.where = (w: unknown) => {
      where = w;
      return obj;
    };
    obj.limit = (n: number) => {
      limit = n;
      return obj;
    };
    obj.then = (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
      tick()
        .then(() => {
          let rows = rowsFor(where);
          if (limit !== undefined) rows = rows.slice(0, limit);
          if (!fields) return rows.map((r) => ({ ...r }));
          return rows.map((r) =>
            Object.fromEntries(Object.keys(fields).map((k) => [k, (r as Record<string, unknown>)[k]])),
          );
        })
        .then(resolve, reject);
    return obj;
  }

  function insertRow(v: Record<string, unknown>, ignoreConflict: boolean): CalRow[] {
    const row = { id: `new-${++h.inserts}`, ...v } as CalRow;
    const clash =
      row.is_default &&
      row.owner_user_id !== null &&
      h.calendars.some(
        (c) => c.is_default && c.organization_id === row.organization_id && c.owner_user_id === row.owner_user_id,
      );
    if (clash) {
      if (ignoreConflict) return [];
      throw Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        constraint_name: 'book_calendars_one_default_per_owner_uidx',
      });
    }
    h.calendars.push(row);
    return [{ ...row }];
  }

  return {
    db: {
      select: (fields?: Record<string, unknown>) => chain(fields),
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
            await tick();
            return insertRow(v, false);
          },
          onConflictDoNothing: () => ({
            returning: async () => {
              await tick();
              return insertRow(v, true);
            },
          }),
        }),
      }),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' },
}));

import { listCalendars } from '../src/services/calendar.service.js';

const cal = (over: Partial<CalRow>): CalRow => ({
  id: PERSONAL,
  organization_id: ORG,
  owner_user_id: USER,
  calendar_type: 'personal',
  name: 'Mine',
  is_default: false,
  ...over,
});

const defaults = () => h.calendars.filter((c) => c.is_default && c.owner_user_id === USER);

beforeEach(() => {
  h.calendars = [];
  h.inserts = 0;
  h.selectSql = [];
});

describe('first load of calendars', () => {
  it('makes one default calendar when two first loads run at once, and both return it', async () => {
    const [a, b] = await Promise.all([
      listCalendars({ organization_id: ORG, user_id: USER }),
      listCalendars({ organization_id: ORG, user_id: USER }),
    ]);

    expect(defaults()).toHaveLength(1);
    const id = defaults()[0]?.id;
    expect(a.data.map((c) => c.id)).toEqual([id]);
    expect(b.data.map((c) => c.id)).toEqual([id]);
  });

  it('makes one default calendar for two concurrent type-filtered first loads, and lists it in neither', async () => {
    const [a, b] = await Promise.all([
      listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'team' }),
      listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'team' }),
    ]);

    expect(defaults()).toHaveLength(1);
    expect(a.data).toEqual([]);
    expect(b.data).toEqual([]);
  });

  it('creates the default calendar on a type-filtered first load without returning it', async () => {
    const { data } = await listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'team' });

    expect(defaults()).toHaveLength(1);
    expect(defaults()[0]).toMatchObject({ calendar_type: 'personal', name: 'My Calendar' });
    expect(data).toEqual([]);
  });

  it('returns the created calendar on a personal-filtered first load', async () => {
    const { data } = await listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'personal' });

    expect(data.map((c) => c.id)).toEqual([defaults()[0]?.id]);
  });
});

describe('the owned-calendar lookup of a type-filtered list', () => {
  it('leaves the bureau calendar out in its SQL, so a user who owns the bureau row and a personal calendar gets no new one', async () => {
    // The bureau row comes first, as it would if it were the older row.
    h.calendars = [
      cal({ id: BUREAU, calendar_type: 'bureau', name: 'Bureau Bookings' }),
      cal({ id: PERSONAL, calendar_type: 'personal', is_default: true }),
    ];

    const { data } = await listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'team' });

    expect(data).toEqual([]);
    expect(h.inserts).toBe(0);
    const lookup = h.selectSql.find((s) => s.includes('"book_calendars"."calendar_type" <>'));
    expect(lookup).toBeDefined();
    expect(lookup).toContain('"book_calendars"."owner_user_id" = ');
  });

  it('still creates a default calendar for a user who owns only the bureau row', async () => {
    h.calendars = [cal({ id: BUREAU, calendar_type: 'bureau', name: 'Bureau Bookings' })];

    const { data } = await listCalendars({ organization_id: ORG, user_id: USER, calendar_type: 'team' });

    expect(data).toEqual([]);
    expect(defaults()).toHaveLength(1);
    expect(defaults()[0]?.calendar_type).toBe('personal');
  });
});
