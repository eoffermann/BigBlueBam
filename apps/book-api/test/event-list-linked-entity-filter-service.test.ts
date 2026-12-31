import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// listEvents({ linked_entity_type, linked_entity_id }) lists only the
// events linked to that entity. The db mock applies the query's WHERE to an
// in-memory table (every `"column" = $n` comparison, all ANDed), so a
// linked-entity filter dropped from the query shows up as extra rows. The
// viewer visibility rule is replaced by TRUE here (it has its own tests),
// which leaves only plain equalities in the WHERE.

const ORG = '61616161-6161-4616-8616-616161616161';
const VIEWER = '62626262-6262-4626-8626-626262626262';
const DEAL = '63636363-6363-4636-8636-636363636363';
const OTHER_DEAL = '63636363-6363-4636-8636-6363636363ff';

const EVENTS = [
  { id: 'kickoff', organization_id: ORG, linked_entity_type: 'bond_deal', linked_entity_id: DEAL },
  { id: 'other-deal', organization_id: ORG, linked_entity_type: 'bond_deal', linked_entity_id: OTHER_DEAL },
  { id: 'same-id-other-type', organization_id: ORG, linked_entity_type: 'bam_task', linked_entity_id: DEAL },
  { id: 'unlinked', organization_id: ORG, linked_entity_type: null, linked_entity_id: null },
];

const dialect = new PgDialect();

function applyWhere(rows: Record<string, unknown>[], where: unknown): Record<string, unknown>[] {
  if (!where) return rows;
  const q = dialect.sqlToQuery(where as never);
  const filters = [...q.sql.matchAll(/"(\w+)" = \$(\d+)/g)].map((m) => ({
    column: m[1]!,
    value: q.params[Number(m[2]) - 1],
  }));
  return rows.filter((r) => filters.every((f) => r[f.column] === f.value));
}

vi.mock('../src/lib/calendar-visibility.js', () => ({
  eventVisibleCondition: vi.fn(() => sql`true`),
}));
vi.mock('../src/db/index.js', () => {
  function chain(fields?: Record<string, unknown>) {
    let where: unknown;
    const obj: any = {};
    obj.from = vi.fn(() => obj);
    obj.where = vi.fn((c: unknown) => {
      where = c;
      return obj;
    });
    for (const k of ['orderBy', 'limit', 'offset']) obj[k] = vi.fn(() => obj);
    obj.then = (ok: Function, bad?: Function) => {
      const rows = applyWhere(EVENTS, where);
      const result = fields && 'count' in fields ? [{ count: rows.length }] : rows;
      return Promise.resolve(result).then(ok as any, bad as any);
    };
    return obj;
  }
  return {
    db: { select: vi.fn((fields?: Record<string, unknown>) => chain(fields)) },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', PUBLIC_URL: 'http://localhost' } }));

describe('listEvents filters by linked entity in the query', () => {
  it('returns only the events linked to the entity', async () => {
    const { listEvents } = await import('../src/services/event.service.js');
    const result = await listEvents({
      organization_id: ORG,
      viewer_id: VIEWER,
      linked_entity_type: 'bond_deal',
      linked_entity_id: DEAL,
    });
    expect(result.data.map((r) => r.id)).toEqual(['kickoff']);
    expect(result.total).toBe(1);
  });

  it('returns every event without a linked-entity filter', async () => {
    const { listEvents } = await import('../src/services/event.service.js');
    const result = await listEvents({ organization_id: ORG, viewer_id: VIEWER });
    expect(result.data).toHaveLength(4);
  });
});
