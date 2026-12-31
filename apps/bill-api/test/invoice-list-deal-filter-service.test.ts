import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// listInvoices({ bond_deal_id }) lists only the org's invoices linked to
// that Bond deal. The db mock applies the query's WHERE to an in-memory
// table (every `"column" = $n` comparison, all ANDed, which is the only
// shape listInvoices builds), so a filter that is dropped from the query
// shows up as extra rows.

const ORG = '51515151-5151-4515-8515-515151515151';
const OTHER_ORG = '51515151-5151-4515-8515-5151515151ff';
const DEAL = '53535353-5353-4535-8535-535353535353';
const OTHER_DEAL = '53535353-5353-4535-8535-5353535353ff';

const INVOICES = [
  { id: 'on-deal', organization_id: ORG, bond_deal_id: DEAL },
  { id: 'other-deal', organization_id: ORG, bond_deal_id: OTHER_DEAL },
  { id: 'no-deal', organization_id: ORG, bond_deal_id: null },
  { id: 'other-org-same-deal', organization_id: OTHER_ORG, bond_deal_id: DEAL },
];

const dialect = new PgDialect();

/** Apply every `"col" = $n` comparison in the WHERE to the rows. */
function applyWhere(rows: Record<string, unknown>[], where: unknown): Record<string, unknown>[] {
  if (!where) return rows;
  const q = dialect.sqlToQuery(where as never);
  const filters = [...q.sql.matchAll(/"(\w+)" = \$(\d+)/g)].map((m) => ({
    column: m[1]!,
    value: q.params[Number(m[2]) - 1],
  }));
  return rows.filter((r) => filters.every((f) => r[f.column] === f.value));
}

vi.mock('../src/db/index.js', () => {
  function chain() {
    let where: unknown;
    const obj: any = {};
    obj.from = vi.fn(() => obj);
    obj.where = vi.fn((c: unknown) => {
      where = c;
      return obj;
    });
    obj.orderBy = vi.fn(() => obj);
    obj.then = (ok: Function, bad?: Function) =>
      Promise.resolve(applyWhere(INVOICES, where)).then(ok as any, bad as any);
    return obj;
  }
  return { db: { select: vi.fn(() => chain()) }, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));

describe('listInvoices filters by Bond deal in the query', () => {
  it('returns only the org invoices linked to the deal', async () => {
    const { listInvoices } = await import('../src/services/invoice.service.js');
    const { data } = await listInvoices({ organization_id: ORG, bond_deal_id: DEAL });
    expect(data.map((r) => r.id)).toEqual(['on-deal']);
  });

  it('returns every org invoice without a deal filter', async () => {
    const { listInvoices } = await import('../src/services/invoice.service.js');
    const { data } = await listInvoices({ organization_id: ORG });
    expect(data.map((r) => r.id).sort()).toEqual(['no-deal', 'on-deal', 'other-deal']);
  });
});
