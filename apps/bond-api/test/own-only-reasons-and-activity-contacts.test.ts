// Bond's "own only" rule (lib/own-only.ts), for two records that name a
// colleague's deal or contact:
//   - the Win/Loss report keeps org totals, but its loss reasons and
//     competitor names (free text written on single deals) come only from
//     the caller's own lost deals below admin;
//   - logging an activity below admin needs a contact the caller owns, or
//     one already linked to the (own) deal the activity names. A
//     colleague's contact is "not found" whether or not a deal is named.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG = '81818181-8181-4818-8818-818181818181';
const CALLER = '82828282-8282-4828-8828-828282828282';
const COLLEAGUE = '83838383-8383-4838-8838-838383838383';
const DEAL_MINE = '84848484-8484-4848-8848-848484848484';
const CONTACT_THEIRS = '85858585-8585-4858-8858-858585858585';
const CONTACT_LINKED = '86868686-8686-4868-8868-868686868686';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.insert,
    update: h.update,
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

// Contacts linked to DEAL_MINE through bond_deal_contacts.
const LINKED_TO_MY_DEAL = new Set([CONTACT_LINKED]);

const TABLES: Record<string, Array<Record<string, unknown>>> = {
  bond_contacts: [
    { id: CONTACT_THEIRS, _owner: COLLEAGUE },
    { id: CONTACT_LINKED, _owner: COLLEAGUE },
  ],
  bond_deals: [
    // winLossRate rows (no id: the report selects aggregate inputs)
    { stage_type: 'lost', value: 500, close_reason: 'Budget frozen at Howell Industries', lost_to_competitor: 'Minnow Charters', owner_id: COLLEAGUE },
    { stage_type: 'lost', value: 200, close_reason: 'Timing', lost_to_competitor: null, owner_id: CALLER },
    { stage_type: 'won', value: 800, close_reason: null, lost_to_competitor: null, owner_id: COLLEAGUE },
    // createActivity's deal lookup
    { id: DEAL_MINE, _owner: CALLER },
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
    const ids = q.params.filter((v) => typeof v === 'string' && all.some((r) => r.id === v));
    if (ids.length > 0) all = all.filter((r) => ids.includes(r.id));
    else if (q.params.some((v) => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) && v !== ORG && v !== CALLER)) {
      // A lookup by an id this table does not hold.
      if (all.some((r) => 'id' in r)) all = [];
    }
    if (table === 'bond_deals' && ids.length === 0) all = all.filter((r) => !('id' in r));
    if (q.params.includes(CALLER) && q.sql.includes('"owner_id" = $')) {
      all = all.filter(
        (r) =>
          r._owner === CALLER ||
          (table === 'bond_contacts' &&
            q.sql.includes('bond_deal_contacts') &&
            q.params.includes(DEAL_MINE) &&
            LINKED_TO_MY_DEAL.has(r.id as string)),
      );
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
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows()).then(res, rej);
  return obj;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.mockSelect.mockImplementation(() => emulatedChain());
  h.insert.mockImplementation(() => ({
    values: () => ({ returning: async () => [{ id: 'new-activity' }] }),
  }));
  h.update.mockImplementation(() => ({ set: () => ({ where: async () => [] }) }));
});

describe('Win/Loss report under own only', () => {
  it("a member gets org totals, but loss reasons and competitors only from its own lost deals", async () => {
    const { winLossRate } = await import('../src/services/analytics.service.js');
    const report = await winLossRate(ORG, undefined, undefined, undefined, CALLER);
    expect(report).toMatchObject({ total_closed: 3, won_count: 1, lost_count: 2, lost_value: 700 });
    expect(report.loss_reasons).toEqual([{ reason: 'Timing', count: 1 }]);
    expect(report.competitors).toEqual([]);
  });

  it('an admin gets every loss reason and competitor', async () => {
    const { winLossRate } = await import('../src/services/analytics.service.js');
    const report = await winLossRate(ORG);
    expect(report.loss_reasons.map((r) => r.reason).sort()).toEqual(['Budget frozen at Howell Industries', 'Timing']);
    expect(report.competitors).toEqual([{ name: 'Minnow Charters', count: 1 }]);
  });
});

describe('Logging an activity under own only', () => {
  const base = { activity_type: 'note', subject: 'Rescue sighting follow-up' };

  it("a member's activity on its own deal and a colleague's unlinked contact is not found", async () => {
    const { createActivity } = await import('../src/services/activity.service.js');
    await expect(
      createActivity({ ...base, deal_id: DEAL_MINE, contact_id: CONTACT_THEIRS } as never, ORG, CALLER, CALLER),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it("a member's activity on a colleague's contact with no deal is not found", async () => {
    const { createActivity } = await import('../src/services/activity.service.js');
    await expect(
      createActivity({ ...base, contact_id: CONTACT_THEIRS } as never, ORG, CALLER, CALLER),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it("a member may log an activity on its own deal for a contact linked to that deal", async () => {
    const { createActivity } = await import('../src/services/activity.service.js');
    await createActivity({ ...base, deal_id: DEAL_MINE, contact_id: CONTACT_LINKED } as never, ORG, CALLER, CALLER);
    expect(h.insert).toHaveBeenCalledTimes(1);
  });

  it('an admin is not limited to its own contacts', async () => {
    const { createActivity } = await import('../src/services/activity.service.js');
    await createActivity({ ...base, deal_id: DEAL_MINE, contact_id: CONTACT_THEIRS } as never, ORG, CALLER, undefined);
    expect(h.insert).toHaveBeenCalledTimes(1);
  });
});
