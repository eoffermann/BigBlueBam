// Bond's "own only" rule (lib/own-only.ts) covers the records other reads
// embed, not just the lists: a company's detail embeds its contacts and
// deals, a contact's detail embeds its deals and recent activities, and
// the activity list and detail and the stale-deal list name deals. Below
// admin each shows only the caller's own.
//
// The db mock emulates the tables: every emulated row carries the owner of
// the record it belongs to (_owner). A select whose WHERE binds the
// caller's id to an owner_id column only sees the caller's rows; any other
// select sees every row. A read that forgets the owner filter shows up as
// a colleague's row in the result.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG = '91919191-9191-4919-8919-919191919191';
const CALLER = '92929292-9292-4929-8929-929292929292';
const COLLEAGUE = '93939393-9393-4939-8939-939393939393';
const COMPANY = '94949494-9494-4949-8949-949494949494';
const CONTACT = '95959595-9595-4959-8959-959595959595';
const ACTIVITY_THEIRS = '96969696-9696-4969-8969-969696969696';

const h = vi.hoisted(() => ({ mockSelect: vi.fn() }));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', BBB_API_INTERNAL_URL: 'http://api:4000', PUBLIC_URL: 'http://localhost' },
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));

const OLD = new Date('2026-01-01T00:00:00Z');

// Rows as each read selects them, by the table its FROM names.
const TABLES: Record<string, Array<Record<string, unknown>>> = {
  bond_companies: [{ id: COMPANY, organization_id: ORG, name: 'Castaway Supply Co', deleted_at: null, _owner: null }],
  bond_contacts: [{ id: CONTACT, organization_id: ORG, first_name: 'Mary Ann', deleted_at: null, _owner: CALLER }],
  bond_contact_companies: [
    { contact_id: 'c-mine', first_name: 'Mine', email: 'mine@example.com', _owner: CALLER },
    { contact_id: 'c-theirs', first_name: 'Theirs', email: 'theirs@example.com', _owner: COLLEAGUE },
  ],
  bond_deal_contacts: [
    { deal_id: 'd-mine', name: 'Mine', value: 100, _owner: CALLER },
    { deal_id: 'd-theirs', name: 'Theirs', value: 900, _owner: COLLEAGUE },
  ],
  bond_deals: [
    {
      id: 'd-mine',
      deal_id: 'd-mine',
      name: 'Mine',
      deal_name: 'Mine',
      value: 100,
      owner_id: CALLER,
      stage_entered_at: OLD,
      rotting_days: 5,
      _owner: CALLER,
    },
    {
      id: 'd-theirs',
      deal_id: 'd-theirs',
      name: 'Theirs',
      deal_name: 'Theirs',
      value: 900,
      owner_id: COLLEAGUE,
      stage_entered_at: OLD,
      rotting_days: 5,
      _owner: COLLEAGUE,
    },
  ],
  bond_activities: [
    { id: 'a-mine', subject: 'Mine', _owner: CALLER },
    { id: ACTIVITY_THEIRS, subject: 'Theirs', _owner: COLLEAGUE },
  ],
};

const dialect = new PgDialect();
function render(cond: unknown): { sql: string; params: unknown[] } {
  if (!cond) return { sql: '', params: [] };
  try {
    return dialect.sqlToQuery(cond as never);
  } catch {
    return { sql: '', params: [] };
  }
}

function emulatedChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  let where: unknown;
  const rows = () => {
    let all = TABLES[table] ?? [];
    const q = render(where);
    // Honour id lookups so single-row reads return the right row.
    const ids = q.params.filter((v) => typeof v === 'string' && all.some((r) => r.id === v));
    if (ids.length > 0) all = all.filter((r) => ids.includes(r.id));
    if (q.params.includes(CALLER) && q.sql.includes('"owner_id" = $')) {
      all = all.filter((r) => r._owner === null || r._owner === CALLER);
    }
    return all;
  };
  obj.from = vi.fn((t: unknown) => {
    try {
      table = getTableName(t as never);
    } catch {
      table = '';
    }
    return obj;
  });
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'offset', 'limit']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

const names = (rows: Array<Record<string, unknown>>) =>
  rows.map((r) => r.first_name ?? r.name ?? r.deal_name ?? r.subject).sort();

describe('Bond own-only covers embedded and per-deal records', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.mockSelect.mockImplementation(() => emulatedChain());
  });

  it("a member's company detail embeds only its own contacts and deals", async () => {
    const { getCompany } = await import('../src/services/company.service.js');
    const company = (await getCompany(COMPANY, ORG, CALLER)) as {
      contacts: Array<Record<string, unknown>>;
      deals: Array<Record<string, unknown>>;
    };
    expect(names(company.contacts)).toEqual(['Mine']);
    expect(names(company.deals)).toEqual(['Mine']);
  });

  it("an admin's company detail embeds every contact and deal", async () => {
    const { getCompany } = await import('../src/services/company.service.js');
    const company = (await getCompany(COMPANY, ORG, undefined)) as {
      contacts: Array<Record<string, unknown>>;
      deals: Array<Record<string, unknown>>;
    };
    expect(names(company.contacts)).toEqual(['Mine', 'Theirs']);
    expect(names(company.deals)).toEqual(['Mine', 'Theirs']);
  });

  it("a member's contact detail embeds only its own deals and activities", async () => {
    const { getContact } = await import('../src/services/contact.service.js');
    const contact = (await getContact(CONTACT, ORG, CALLER)) as {
      deals: Array<Record<string, unknown>>;
      recent_activities: Array<Record<string, unknown>>;
    };
    expect(names(contact.deals)).toEqual(['Mine']);
    expect(names(contact.recent_activities)).toEqual(['Mine']);
  });

  it('the activity list shows a member only the activities of its own records', async () => {
    const { listActivities } = await import('../src/services/activity.service.js');
    const result = await listActivities({ organization_id: ORG, visibility_owner_id: CALLER });
    expect(names(result.data as Array<Record<string, unknown>>)).toEqual(['Mine']);
  });

  it("a colleague's activity is not found for a member", async () => {
    const { getActivity } = await import('../src/services/activity.service.js');
    await expect(getActivity(ACTIVITY_THEIRS, ORG, CALLER)).rejects.toMatchObject({ statusCode: 404 });
    await expect(getActivity(ACTIVITY_THEIRS, ORG, undefined)).resolves.toMatchObject({ id: ACTIVITY_THEIRS });
  });

  it('the stale-deal list shows a member only its own deals', async () => {
    const { staleDeals } = await import('../src/services/analytics.service.js');
    const mine = await staleDeals(ORG, undefined, CALLER);
    expect(mine.stale_deals.map((d) => d.deal_name)).toEqual(['Mine']);
    const all = await staleDeals(ORG, undefined, undefined);
    expect(all.stale_deals.map((d) => d.deal_name).sort()).toEqual(['Mine', 'Theirs']);
  });
});
