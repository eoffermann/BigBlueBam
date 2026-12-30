// A Bond deal may only be linked to a company in its own org, and deal and
// company reads only ever show records from the caller's org.
//
// The db mock emulates the tables: a select whose WHERE carries the caller's
// org id only sees that org's rows; any other select sees every row. That
// way a read that forgets its org filter shows up as a cross-org row.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const DEAL_A = '00000000-0000-4000-8000-0000000009a2';
const DEAL_B = '00000000-0000-4000-8000-0000000009b1';
const COMPANY_A = '00000000-0000-4000-8000-0000000009a1';
const COMPANY_B = '00000000-0000-4000-8000-0000000009b2';
const COMPANY_B_GONE = '00000000-0000-4000-8000-0000000009b6';
const PIPELINE_B = '00000000-0000-4000-8000-0000000009b3';
const STAGE_B = '00000000-0000-4000-8000-0000000009b4';
const USER_B = '00000000-0000-4000-8000-0000000009b5';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: h.mockUpdate,
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    PUBLIC_URL: 'http://localhost',
  },
}));

vi.mock('../src/lib/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(async () => undefined),
}));

const TABLES: Record<string, Array<Record<string, unknown>>> = {
  bond_deals: [
    {
      id: DEAL_B,
      organization_id: ORG_B,
      pipeline_id: PIPELINE_B,
      stage_id: STAGE_B,
      name: 'Org B deal',
      company_id: COMPANY_A,
      owner_id: null,
      deleted_at: null,
    },
    {
      id: DEAL_A,
      organization_id: ORG_A,
      pipeline_id: 'pa',
      stage_id: 'sa',
      name: 'Org A pipeline deal',
      company_id: COMPANY_B,
      owner_id: null,
      deleted_at: null,
    },
  ],
  bond_companies: [
    {
      id: COMPANY_A,
      organization_id: ORG_A,
      name: 'Org A Strategic Account',
      domain: 'org-a-customer.example',
      deleted_at: null,
    },
    {
      id: COMPANY_B,
      organization_id: ORG_B,
      name: 'Org B Customer',
      domain: 'org-b-customer.example',
      deleted_at: null,
    },
    {
      id: COMPANY_B_GONE,
      organization_id: ORG_B,
      name: 'Org B Former Customer',
      domain: 'org-b-former.example',
      deleted_at: new Date('2026-01-01T00:00:00Z'),
    },
  ],
  bond_pipelines: [{ id: PIPELINE_B, organization_id: ORG_B, currency: 'USD' }],
  bond_pipeline_stages: [{ id: STAGE_B, pipeline_id: PIPELINE_B, probability_pct: 10 }],
};

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}
function sqlText(cond: unknown): string {
  if (!cond) return '';
  try {
    return dialect.sqlToQuery(cond as never).sql;
  } catch {
    return '';
  }
}

function emulatedChain(callerOrg: string) {
  const obj: Record<string, unknown> = {};
  let table = '';
  let where: unknown;
  const rows = () => {
    const tableRows = TABLES[table] ?? [];
    let all = tableRows;
    const p = params(where);
    if (p.includes(callerOrg)) {
      all = all.filter((r) => !('organization_id' in r) || r.organization_id === callerOrg);
    }
    // Honour id lookups so single-row reads return the right row.
    const ids = p.filter((v) => typeof v === 'string' && tableRows.some((r) => r.id === v));
    if (ids.length > 0) all = all.filter((r) => ids.includes(r.id as string));
    // Honour soft-delete filters.
    if (sqlText(where).includes('"deleted_at" is null')) all = all.filter((r) => r.deleted_at == null);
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
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'offset']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.limit = vi.fn(() => obj);
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function writeChain(result: unknown[]) {
  const obj: Record<string, unknown> = {};
  for (const m of ['values', 'set', 'where', 'onConflictDoNothing']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => result);
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(res, rej);
  return obj;
}

describe('bond deals only link and show companies from the same org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.mockSelect.mockImplementation(() => emulatedChain(ORG_B));
  });

  it('getDeal returns no company data for a company_id owned by another org', async () => {
    const { getDeal } = await import('../src/services/deal.service.js');

    const deal = (await getDeal(DEAL_B, ORG_B)) as { company: unknown } | null;

    expect(deal).not.toBeNull();
    expect(deal!.company ?? null).toBeNull();
    expect(JSON.stringify(deal)).not.toContain('org-a-customer.example');
  });

  it('getDeal still returns the linked company when it is in the same org', async () => {
    TABLES.bond_deals[0]!.company_id = COMPANY_B;
    try {
      const { getDeal } = await import('../src/services/deal.service.js');
      const deal = (await getDeal(DEAL_B, ORG_B)) as { company: { id: string } | null } | null;
      expect(deal?.company?.id).toBe(COMPANY_B);
    } finally {
      TABLES.bond_deals[0]!.company_id = COMPANY_A;
    }
  });

  it('createDeal rejects a company_id from another org', async () => {
    const { createDeal } = await import('../src/services/deal.service.js');
    await expect(
      createDeal(
        { name: 'New', pipeline_id: PIPELINE_B, stage_id: STAGE_B, company_id: COMPANY_A },
        ORG_B,
        USER_B,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('createDeal accepts a company_id from the same org', async () => {
    h.mockInsert.mockImplementation(() =>
      writeChain([{ id: 'new-deal', organization_id: ORG_B, company_id: COMPANY_B }]),
    );
    const { createDeal } = await import('../src/services/deal.service.js');
    const deal = await createDeal(
      { name: 'New', pipeline_id: PIPELINE_B, stage_id: STAGE_B, company_id: COMPANY_B },
      ORG_B,
      USER_B,
    );
    expect(deal.company_id).toBe(COMPANY_B);
  });

  it('updateDeal rejects a company_id from another org', async () => {
    const { updateDeal } = await import('../src/services/deal.service.js');
    await expect(
      updateDeal(DEAL_B, ORG_B, { company_id: COMPANY_A }, USER_B),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it('updateDeal accepts a same-org company_id and allows clearing it', async () => {
    h.mockUpdate.mockImplementation(() =>
      writeChain([{ id: DEAL_B, organization_id: ORG_B, company_id: COMPANY_B }]),
    );
    const { updateDeal } = await import('../src/services/deal.service.js');
    const linked = await updateDeal(DEAL_B, ORG_B, { company_id: COMPANY_B }, USER_B);
    expect(linked.company_id).toBe(COMPANY_B);
    await expect(updateDeal(DEAL_B, ORG_B, { company_id: null }, USER_B)).resolves.toBeDefined();
  });

  it('updateDeal keeps an unchanged link to a company that was since deleted', async () => {
    TABLES.bond_deals[0]!.company_id = COMPANY_B_GONE;
    h.mockUpdate.mockImplementation(() =>
      writeChain([{ id: DEAL_B, organization_id: ORG_B, company_id: COMPANY_B_GONE, name: 'Renamed' }]),
    );
    try {
      const { updateDeal } = await import('../src/services/deal.service.js');
      const updated = await updateDeal(
        DEAL_B,
        ORG_B,
        { name: 'Renamed', company_id: COMPANY_B_GONE },
        USER_B,
      );
      expect(updated.name).toBe('Renamed');
    } finally {
      TABLES.bond_deals[0]!.company_id = COMPANY_A;
    }
  });

  it('updateDeal refuses a new link to a deleted company', async () => {
    const { updateDeal } = await import('../src/services/deal.service.js');
    await expect(
      updateDeal(DEAL_B, ORG_B, { company_id: COMPANY_B_GONE }, USER_B),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it('updateDeal refuses re-sending a stored link to another org', async () => {
    // DEAL_B still carries COMPANY_A (org A) from before links were checked.
    const { updateDeal } = await import('../src/services/deal.service.js');
    await expect(
      updateDeal(DEAL_B, ORG_B, { name: 'x', company_id: COMPANY_A }, USER_B),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it("getCompany lists only the caller org's deals for the company", async () => {
    const { getCompany } = await import('../src/services/company.service.js');
    const company = (await getCompany(COMPANY_B, ORG_B)) as { deals: Array<{ id: string }> };
    expect(company.deals.map((d) => d.id)).not.toContain(DEAL_A);
  });
});
