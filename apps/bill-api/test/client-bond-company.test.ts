// A Bill client may only be linked to a Bond company in the same org, and the
// client list only shows the name of a same-org Bond company.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const mockSelect = vi.fn();
const mockInsert = vi.fn();
const mockUpdate = vi.fn();
const mockExecute = vi.fn();

vi.mock('../src/db/index.js', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: vi.fn(),
    execute: mockExecute,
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
    PUBLIC_URL: 'http://localhost',
    COOKIE_SECURE: false,
  },
}));

const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_B = '00000000-0000-4000-8000-0000000000b1';
const CLIENT_B = '00000000-0000-4000-8000-0000000000b2';
const COMPANY_A = '00000000-0000-4000-8000-0000000000a1';
const COMPANY_B = '00000000-0000-4000-8000-0000000000b3';
const COMPANY_B_GONE = '00000000-0000-4000-8000-0000000000b4';

function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const m of ['from', 'where', 'orderBy', 'set', 'values', 'leftJoin', 'innerJoin']) {
    obj[m] = vi.fn().mockReturnValue(obj);
  }
  obj.limit = vi.fn().mockResolvedValue(result);
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

// The bond_companies lookup is a raw query; answer it from a small table so
// only a same-org, live company is found.
const BOND_COMPANIES = [
  { id: COMPANY_A, organization_id: 'org-a', deleted_at: null as string | null },
  { id: COMPANY_B, organization_id: ORG_B, deleted_at: null as string | null },
  { id: COMPANY_B_GONE, organization_id: ORG_B, deleted_at: '2026-01-01T00:00:00Z' as string | null },
];
const dialect = new PgDialect();
function emulateBondCompanyLookup(query: unknown) {
  const { sql: text, params } = dialect.sqlToQuery(query as never);
  const liveOnly = text.includes('deleted_at IS NULL');
  return BOND_COMPANIES.filter(
    (c) =>
      params.includes(c.id) &&
      params.includes(c.organization_id) &&
      (!liveOnly || c.deleted_at === null),
  ).map((c) => ({ id: c.id }));
}

describe('bill client bond_company_id stays in the caller org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mockExecute.mockImplementation(async (q: unknown) => emulateBondCompanyLookup(q));
  });

  it('createClient rejects a Bond company from another org', async () => {
    const { createClient } = await import('../src/services/client.service.js');
    await expect(
      createClient({ name: 'X', bond_company_id: COMPANY_A }, ORG_B, USER_B),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('createClient accepts a Bond company from the same org', async () => {
    mockInsert.mockReturnValue(chainable([{ id: CLIENT_B, bond_company_id: COMPANY_B }]));
    const { createClient } = await import('../src/services/client.service.js');
    const client = await createClient({ name: 'X', bond_company_id: COMPANY_B }, ORG_B, USER_B);
    expect(client.bond_company_id).toBe(COMPANY_B);
  });

  it('updateClient rejects a Bond company from another org', async () => {
    mockSelect.mockReturnValue(chainable([{ id: CLIENT_B, organization_id: ORG_B }]));
    const { updateClient } = await import('../src/services/client.service.js');
    await expect(
      updateClient(CLIENT_B, ORG_B, { bond_company_id: COMPANY_A }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('updateClient accepts a Bond company from the same org', async () => {
    mockSelect.mockReturnValue(chainable([{ id: CLIENT_B, organization_id: ORG_B }]));
    mockUpdate.mockReturnValue(chainable([{ id: CLIENT_B, bond_company_id: COMPANY_B }]));
    const { updateClient } = await import('../src/services/client.service.js');
    const updated = await updateClient(CLIENT_B, ORG_B, { bond_company_id: COMPANY_B });
    expect(updated.bond_company_id).toBe(COMPANY_B);
  });

  it('updateClient keeps an unchanged link to a Bond company that was since deleted', async () => {
    mockSelect.mockReturnValue(
      chainable([{ id: CLIENT_B, organization_id: ORG_B, bond_company_id: COMPANY_B_GONE }]),
    );
    mockUpdate.mockReturnValue(chainable([{ id: CLIENT_B, name: 'Renamed', bond_company_id: COMPANY_B_GONE }]));
    const { updateClient } = await import('../src/services/client.service.js');
    const updated = await updateClient(CLIENT_B, ORG_B, { name: 'Renamed', bond_company_id: COMPANY_B_GONE });
    expect(updated.name).toBe('Renamed');
  });

  it('updateClient refuses a new link to a deleted Bond company', async () => {
    mockSelect.mockReturnValue(
      chainable([{ id: CLIENT_B, organization_id: ORG_B, bond_company_id: COMPANY_B }]),
    );
    const { updateClient } = await import('../src/services/client.service.js');
    await expect(
      updateClient(CLIENT_B, ORG_B, { bond_company_id: COMPANY_B_GONE }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('updateClient refuses re-sending a stored link to another org', async () => {
    mockSelect.mockReturnValue(
      chainable([{ id: CLIENT_B, organization_id: ORG_B, bond_company_id: COMPANY_A }]),
    );
    const { updateClient } = await import('../src/services/client.service.js');
    await expect(
      updateClient(CLIENT_B, ORG_B, { name: 'x', bond_company_id: COMPANY_A }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('listClients joins bond_companies on the client org', async () => {
    const settings = chainable([{ default_currency: 'USD' }]);
    const rows = chainable([]);
    mockSelect.mockReturnValueOnce(settings).mockReturnValueOnce(rows);
    const { listClients } = await import('../src/services/client.service.js');
    await listClients({ organization_id: ORG_B });
    const joinOn = rows.leftJoin.mock.calls[0]?.[1];
    const { sql: text } = dialect.sqlToQuery(joinOn);
    expect(text).toContain('bond_companies.organization_id');
  });
});
