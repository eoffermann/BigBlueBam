import { describe, it, expect, vi, beforeEach } from 'vitest';

// Ad-hoc results with a historical date range are cached for five minutes.
// The cache key must cover the whole query (product, entity, every nested
// field), the org and, when a row rule applies, the viewer, so two different
// queries never share an entry.

const h = vi.hoisted(() => ({ mockBegin: vi.fn() }));

vi.mock('../src/db/index.js', () => ({
  db: { execute: vi.fn() },
  readDb: { execute: vi.fn() },
  connection: { end: vi.fn() },
  readConnection: { end: vi.fn(), begin: h.mockBegin },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    QUERY_TIMEOUT_MS: 10000,
    CACHE_TTL_SECONDS: 60,
  },
}));

import { CacheService } from '../src/services/cache.service.js';

const svc = new CacheService({} as never, 60);

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const USER_1 = '00000000-0000-0000-0000-0000000000c1';
const USER_2 = '00000000-0000-0000-0000-0000000000c2';
const RANGE = { start: '2025-01-01', end: '2025-01-31' };

describe('bench ad-hoc cache hash covers nested query fields', () => {
  it('configs differing only in measures[0].field hash differently', () => {
    const a = svc.hashQueryConfig({ measures: [{ field: 'amount', agg: 'sum' }], date_range: RANGE });
    const b = svc.hashQueryConfig({ measures: [{ field: 'value', agg: 'sum' }], date_range: RANGE });
    expect(a).not.toBe(b);
  });

  it('configs differing only in a filter value hash differently', () => {
    const a = svc.hashQueryConfig({
      measures: [{ field: 'id', agg: 'count' }],
      filters: [{ field: 'owner_id', op: 'eq', value: 'alice' }],
    });
    const b = svc.hashQueryConfig({
      measures: [{ field: 'id', agg: 'count' }],
      filters: [{ field: 'owner_id', op: 'eq', value: 'bob' }],
    });
    expect(a).not.toBe(b);
  });

  it('equal configs hash alike whatever the key order', () => {
    const a = svc.hashQueryConfig({ measures: [{ field: 'id', agg: 'count' }], limit: 5 });
    const b = svc.hashQueryConfig({ limit: 5, measures: [{ agg: 'count', field: 'id' }] });
    expect(a).toBe(b);
  });
});

describe('bench ad-hoc cache key per query, org and viewer', () => {
  const keys: string[] = [];
  const store = new Map<string, unknown>();
  const cache = {
    hashQueryConfig: (c: Record<string, unknown>) => svc.hashQueryConfig(c),
    buildAdHocCacheKey: (hash: string, range: unknown, org: string) =>
      svc.buildAdHocCacheKey(hash, range as never, org),
    getAdHoc: vi.fn(async (key: string) => {
      keys.push(key);
      return store.get(key) ?? null;
    }),
    setAdHoc: vi.fn(async (key: string, data: unknown) => {
      store.set(key, data);
    }),
  };

  beforeEach(() => {
    keys.length = 0;
    store.clear();
    h.mockBegin.mockImplementation(async () => [{ n: 1 }]);
  });

  async function keyFor(
    product: string,
    entity: string,
    measures: Array<{ field: string; agg: 'count' | 'sum' }>,
    org: string,
    viewer: { userId: string; role: string; isSuperuser: boolean },
  ): Promise<string> {
    const q = await import('../src/services/query.service.js');
    q.setQueryCacheService(cache as never);
    await q.executeQuery(product, entity, { measures, date_range: RANGE }, org, viewer);
    return keys[keys.length - 1]!;
  }

  it('gives different sources with the same config different keys', async () => {
    const admin = { userId: USER_1, role: 'admin', isSuperuser: false };
    const a = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, admin);
    const b = await keyFor('bond', 'contacts', [{ field: 'id', agg: 'count' }], ORG_A, admin);
    const c = await keyFor('blast', 'campaigns', [{ field: 'id', agg: 'count' }], ORG_A, admin);
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('gives different measures different keys', async () => {
    const admin = { userId: USER_1, role: 'admin', isSuperuser: false };
    const a = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, admin);
    const b = await keyFor('bond', 'deals', [{ field: 'value', agg: 'sum' }], ORG_A, admin);
    expect(a).not.toBe(b);
  });

  it('gives different orgs different keys', async () => {
    const a = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, {
      userId: USER_1, role: 'admin', isSuperuser: false,
    });
    const b = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_B, {
      userId: USER_2, role: 'admin', isSuperuser: false,
    });
    expect(a).toContain(ORG_A);
    expect(b).toContain(ORG_B);
    expect(a).not.toBe(b);
  });

  it('keeps restricted viewers apart and shares the entry between org admins', async () => {
    const m1 = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, {
      userId: USER_1, role: 'member', isSuperuser: false,
    });
    const m2 = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, {
      userId: USER_2, role: 'member', isSuperuser: false,
    });
    const a1 = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, {
      userId: USER_1, role: 'admin', isSuperuser: false,
    });
    const a2 = await keyFor('bond', 'deals', [{ field: 'id', agg: 'count' }], ORG_A, {
      userId: USER_2, role: 'owner', isSuperuser: false,
    });
    expect(m1).not.toBe(m2);
    expect(m1).not.toBe(a1);
    expect(a1).toBe(a2);
  });

  it('validates the query before looking in the cache', async () => {
    const q = await import('../src/services/query.service.js');
    q.setQueryCacheService(cache as never);
    const lookupsBefore = cache.getAdHoc.mock.calls.length;
    await expect(
      q.executeQuery(
        'bam',
        'tasks',
        { measures: [{ field: 'id', agg: 'count' }], dimensions: [{ field: 'title' }], date_range: RANGE },
        ORG_A,
        { userId: USER_1, role: 'admin', isSuperuser: false },
      ),
    ).rejects.toThrow(/Field not available/);
    expect(cache.getAdHoc.mock.calls.length).toBe(lookupsBefore);
  });
});
