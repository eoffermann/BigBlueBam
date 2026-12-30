// POST /v1/widgets/:id/query and /v1/widgets/:id/refresh load the widget
// inside the caller's org only, before any cache read or write. Cached widget
// results are keyed by org, widget and viewer scope, so one org's results can
// never answer another org's request.
//
// The db mock emulates the real table: the widget exists only in org A, so a
// lookup that carries org B's id finds nothing; any other lookup finds it.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockExecute: vi.fn(),
  mockBegin: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: h.mockExecute,
  },
  readDb: { execute: h.mockExecute },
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

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const WIDGET_A = '00000000-0000-4000-8000-0000000006a1';
const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b1';

const ADMIN_A = { userId: USER_A, role: 'admin', isSuperuser: false };
const MEMBER_A = { userId: USER_A, role: 'member', isSuperuser: false };
const ADMIN_B = { userId: USER_B, role: 'admin', isSuperuser: false };

const ORG_A_WIDGET = {
  id: WIDGET_A,
  dashboard_id: '00000000-0000-4000-8000-0000000005a1',
  name: 'Pipeline by owner',
  widget_type: 'table',
  data_source: 'bond',
  entity: 'deals',
  query_config: { measures: [{ field: 'value', agg: 'sum' }] },
  viz_config: {},
  kpi_config: null,
  cache_ttl_seconds: null,
};
const ORG_A_ROWS = [{ owner: 'alice@org-a.example', sum_value: 900000 }];

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}

function widgetTableChain() {
  const obj: Record<string, unknown> = {};
  let where: unknown;
  const rows = () => (params(where).includes(ORG_B) ? [] : [{ widget: ORG_A_WIDGET }]);
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.limit = vi.fn(() => Promise.resolve(rows()));
  return obj;
}

function fakeCache(initial: unknown = null) {
  return {
    get: vi.fn(async (..._args: unknown[]) => initial),
    set: vi.fn(async (..._args: unknown[]) => {}),
    invalidate: vi.fn(async (..._args: unknown[]) => {}),
    invalidateWidget: vi.fn(async (..._args: unknown[]) => {}),
  };
}

describe('bench widget query is org-scoped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.mockSelect.mockImplementation(() => widgetTableChain());
    h.mockBegin.mockImplementation(async () => [{ sum_value: 1 }]);
  });

  it("does not serve org A's cached widget result to an org B caller", async () => {
    const widgetService = await import('../src/services/widget.service.js');
    // A cache that would answer any key with org A's rows.
    const cache = fakeCache({ rows: ORG_A_ROWS });
    widgetService.setCacheService(cache as never);

    let result: unknown;
    let error: unknown;
    try {
      result = await widgetService.executeWidgetQuery(WIDGET_A, ORG_B, ADMIN_B);
    } catch (e) {
      error = e;
    }

    expect((error as { statusCode?: number } | undefined)?.statusCode).toBe(404);
    expect(JSON.stringify(result ?? null)).not.toContain('alice@org-a.example');
    expect(cache.get).not.toHaveBeenCalled();
  });

  it("does not let an org B caller invalidate or overwrite org A's widget cache", async () => {
    const widgetService = await import('../src/services/widget.service.js');
    const cache = fakeCache();
    widgetService.setCacheService(cache as never);

    const error = await widgetService
      .refreshWidgetQuery(WIDGET_A, ORG_B, ADMIN_B)
      .then(() => null)
      .catch((e: unknown) => e);

    expect((error as { statusCode?: number } | null)?.statusCode).toBe(404);
    expect(cache.invalidate).not.toHaveBeenCalled();
    expect(cache.invalidateWidget).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('serves and caches the widget for a caller in its own org, keyed by org and scope', async () => {
    const widgetService = await import('../src/services/widget.service.js');
    const cache = fakeCache();
    widgetService.setCacheService(cache as never);

    const result = await widgetService.executeWidgetQuery(WIDGET_A, ORG_A, ADMIN_A);
    expect(result.rows).toEqual([{ sum_value: 1 }]);
    expect(cache.get).toHaveBeenCalledWith(ORG_A, WIDGET_A, 'org');
    expect(cache.set.mock.calls[0]!.slice(0, 3)).toEqual([ORG_A, WIDGET_A, 'org']);
  });

  it('keeps a restricted viewer in a per-user cache scope', async () => {
    const widgetService = await import('../src/services/widget.service.js');
    const cache = fakeCache();
    widgetService.setCacheService(cache as never);

    await widgetService.executeWidgetQuery(WIDGET_A, ORG_A, MEMBER_A);
    expect(cache.get).toHaveBeenCalledWith(ORG_A, WIDGET_A, `u:${USER_A}`);
  });

  it('refreshes the widget for a caller in its own org', async () => {
    const widgetService = await import('../src/services/widget.service.js');
    const cache = fakeCache();
    widgetService.setCacheService(cache as never);

    const result = await widgetService.refreshWidgetQuery(WIDGET_A, ORG_A, ADMIN_A);
    expect(result.rows).toEqual([{ sum_value: 1 }]);
    expect(cache.invalidateWidget).toHaveBeenCalledWith(ORG_A, WIDGET_A);
    expect(cache.set.mock.calls[0]!.slice(0, 3)).toEqual([ORG_A, WIDGET_A, 'org']);
  });

  it('refuses a guest before the cache is read', async () => {
    const widgetService = await import('../src/services/widget.service.js');
    const cache = fakeCache({ rows: ORG_A_ROWS });
    widgetService.setCacheService(cache as never);

    const error = await widgetService
      .executeWidgetQuery(WIDGET_A, ORG_A, { userId: USER_A, role: 'guest', isSuperuser: false })
      .then(() => null)
      .catch((e: unknown) => e);
    expect((error as { statusCode?: number } | null)?.statusCode).toBe(403);
    expect(cache.get).not.toHaveBeenCalled();
  });
});
