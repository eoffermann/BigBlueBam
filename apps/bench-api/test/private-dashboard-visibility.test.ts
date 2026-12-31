// A Private Bench dashboard is readable only by the user who created it,
// the org's owners and admins, and a SuperUser. Its widgets follow the
// dashboard: another member cannot list, read, run, refresh, add to, change
// or delete them, nor read, list or duplicate the dashboard itself. Each is
// reported as not found. Project and Organization dashboards stay readable
// by everyone in the org.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockExecute: vi.fn(),
  mockBegin: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: h.mockUpdate,
    delete: h.mockDelete,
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

const ORG = '00000000-0000-4000-8000-0000000000c1';
const OWNER_ID = '00000000-0000-4000-8000-0000000000c2';
const OTHER_ID = '00000000-0000-4000-8000-0000000000c3';
const DASH = '00000000-0000-4000-8000-0000000000c4';
const WIDGET = '00000000-0000-4000-8000-0000000000c5';

const AUTHOR = { userId: OWNER_ID, role: 'member', isSuperuser: false };
const OTHER_MEMBER = { userId: OTHER_ID, role: 'member', isSuperuser: false };
const OTHER_VIEWER = { userId: OTHER_ID, role: 'viewer', isSuperuser: false };
const OTHER_GUEST = { userId: OTHER_ID, role: 'guest', isSuperuser: false };
const ORG_ADMIN = { userId: OTHER_ID, role: 'admin', isSuperuser: false };
const SUPERUSER = { userId: OTHER_ID, role: 'member', isSuperuser: true };

let visibility = 'private';

function dashboardRow() {
  return {
    id: DASH,
    organization_id: ORG,
    project_id: null,
    name: 'Marketing Performance',
    description: null,
    layout: [],
    visibility,
    is_default: false,
    auto_refresh_seconds: null,
    created_by: OWNER_ID,
    updated_by: OWNER_ID,
    created_at: new Date(),
    updated_at: new Date(),
  };
}

function widgetRow() {
  return {
    id: WIDGET,
    dashboard_id: DASH,
    name: 'Open rate',
    widget_type: 'kpi_card',
    data_source: 'bam',
    entity: 'tasks',
    query_config: { measures: [{ field: 'id', agg: 'count' }] },
    viz_config: {},
    kpi_config: null,
    cache_ttl_seconds: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
}

/**
 * A select chain that answers like the real tables. The row shape follows
 * the columns asked for: getWidget's { widget, dashboard_* } join,
 * listWidgets' flat join, a dashboard row, or the widget-count group.
 */
function chain(fields: Record<string, unknown> | undefined) {
  const keys = Object.keys(fields ?? {});
  let rows: unknown[];
  if (keys.includes('cron_expression')) {
    // listReports: one scheduled report on the dashboard.
    rows = [
      {
        id: 'report-1',
        name: 'Weekly marketing',
        dashboard_id: DASH,
        dashboard_name: 'Marketing Performance',
        dashboard_visibility: visibility,
        dashboard_created_by: OWNER_ID,
        cron_expression: '0 9 * * 1',
        delivery_method: 'email',
        delivery_target: 'skipper@gilligantravel.example',
      },
    ];
  } else if (keys.includes('widget')) {
    rows = [{ widget: widgetRow(), dashboard_visibility: visibility, dashboard_created_by: OWNER_ID }];
  } else if (keys.includes('dashboard_name')) {
    const w = widgetRow();
    rows = [
      {
        id: w.id,
        name: w.name,
        widget_type: w.widget_type,
        data_source: w.data_source,
        entity: w.entity,
        query_config: w.query_config,
        dashboard_id: DASH,
        dashboard_name: 'Marketing Performance',
        dashboard_visibility: visibility,
        dashboard_created_by: OWNER_ID,
        created_at: w.created_at,
        updated_at: w.updated_at,
      },
    ];
  } else if (keys.includes('count')) {
    rows = [{ dashboard_id: DASH, count: 1 }];
  } else if (keys.length === 0 || keys.includes('visibility')) {
    rows = [dashboardRow()];
  } else {
    rows = [];
  }
  const obj: Record<string, unknown> = {};
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej);
  for (const m of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'groupBy']) obj[m] = vi.fn(() => obj);
  obj.limit = vi.fn(() => Promise.resolve(rows));
  return obj;
}

function fakeCache() {
  return {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    invalidate: vi.fn(async () => {}),
    invalidateWidget: vi.fn(async () => {}),
  };
}

function status(e: unknown): number | undefined {
  return (e as { statusCode?: number } | null | undefined)?.statusCode;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  return p.then(() => null).catch((e: unknown) => e);
}

describe('Private Bench dashboards and their widgets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    visibility = 'private';
    h.mockSelect.mockImplementation((fields?: Record<string, unknown>) => chain(fields));
    h.mockBegin.mockImplementation(async () => [{ count_id: 1 }]);
    h.mockInsert.mockImplementation(() => {
      throw new Error('insert must not run');
    });
    h.mockUpdate.mockImplementation(() => {
      throw new Error('update must not run');
    });
    h.mockDelete.mockImplementation(() => {
      throw new Error('delete must not run');
    });
  });

  it("hides another user's private widget from a member", async () => {
    const svc = await import('../src/services/widget.service.js');
    expect(status(await caught(svc.getWidget(WIDGET, ORG, OTHER_MEMBER)))).toBe(404);
    expect(status(await caught(svc.getWidget(WIDGET, ORG, OTHER_VIEWER)))).toBe(404);
  });

  it('serves a private widget to its author, an org admin and a SuperUser', async () => {
    const svc = await import('../src/services/widget.service.js');
    for (const viewer of [AUTHOR, ORG_ADMIN, SUPERUSER]) {
      const w = await svc.getWidget(WIDGET, ORG, viewer);
      expect(w.id).toBe(WIDGET);
    }
  });

  it('serves a widget on an organization dashboard to any member', async () => {
    visibility = 'organization';
    const svc = await import('../src/services/widget.service.js');
    const w = await svc.getWidget(WIDGET, ORG, OTHER_MEMBER);
    expect(w.id).toBe(WIDGET);
  });

  it("does not run or refresh another user's private widget, and never touches the cache", async () => {
    const svc = await import('../src/services/widget.service.js');
    const cache = fakeCache();
    svc.setCacheService(cache as never);
    expect(status(await caught(svc.executeWidgetQuery(WIDGET, ORG, OTHER_MEMBER)))).toBe(404);
    expect(status(await caught(svc.refreshWidgetQuery(WIDGET, ORG, OTHER_MEMBER)))).toBe(404);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.invalidateWidget).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    expect(h.mockBegin).not.toHaveBeenCalled();
  });

  it("does not change, delete or add to another user's private dashboard widgets", async () => {
    const svc = await import('../src/services/widget.service.js');
    expect(status(await caught(svc.updateWidget(WIDGET, { name: 'x' }, ORG, OTHER_MEMBER)))).toBe(404);
    expect(status(await caught(svc.deleteWidget(WIDGET, ORG, OTHER_MEMBER)))).toBe(404);
    expect(
      status(
        await caught(
          svc.createWidget(
            DASH,
            ORG,
            {
              name: 'Added',
              widget_type: 'kpi_card',
              data_source: 'bam',
              entity: 'tasks',
              query_config: { measures: [{ field: 'id', agg: 'count' }] },
            },
            OTHER_MEMBER,
          ),
        ),
      ),
    ).toBe(404);
    expect(h.mockUpdate).not.toHaveBeenCalled();
    expect(h.mockDelete).not.toHaveBeenCalled();
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it("leaves another user's private widgets out of the widget list", async () => {
    const svc = await import('../src/services/widget.service.js');
    expect(await svc.listWidgets(ORG, OTHER_MEMBER)).toEqual([]);
    const own = await svc.listWidgets(ORG, AUTHOR);
    expect(own.map((w) => w.id)).toEqual([WIDGET]);
  });

  it("hides another user's private dashboard from detail, list and duplicate", async () => {
    const svc = await import('../src/services/dashboard.service.js');
    expect(status(await caught(svc.getDashboard(DASH, ORG, OTHER_MEMBER)))).toBe(404);
    expect(await svc.listDashboards(ORG, {}, OTHER_MEMBER)).toEqual([]);
    expect(status(await caught(svc.duplicateDashboard(DASH, ORG, OTHER_MEMBER)))).toBe(404);
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  // PATCH /dashboards/:id answers with the whole dashboard and its widgets,
  // and can set visibility, so changing a dashboard must never need less
  // than reading it. Viewers and guests are not members, but they are not
  // admins either: only the creator, an owner or an admin may change it.
  it("does not let a viewer or guest change another user's private dashboard", async () => {
    const svc = await import('../src/services/dashboard.service.js');
    for (const role of ['viewer', 'guest']) {
      expect(status(await caught(svc.updateDashboard(DASH, ORG, OTHER_ID, {}, role)))).toBe(404);
      expect(
        status(await caught(svc.updateDashboard(DASH, ORG, OTHER_ID, { visibility: 'organization' }, role))),
      ).toBe(404);
    }
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it("does not let a viewer or guest delete another user's dashboard", async () => {
    const svc = await import('../src/services/dashboard.service.js');
    for (const role of ['viewer', 'guest']) {
      expect(status(await caught(svc.deleteDashboard(DASH, ORG, OTHER_ID, role)))).toBe(404);
    }
    visibility = 'organization';
    for (const role of ['viewer', 'guest']) {
      expect(status(await caught(svc.deleteDashboard(DASH, ORG, OTHER_ID, role)))).toBe(403);
      expect(status(await caught(svc.updateDashboard(DASH, ORG, OTHER_ID, { name: 'x' }, role)))).toBe(403);
    }
    expect(h.mockDelete).not.toHaveBeenCalled();
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  // Changing a widget changes its dashboard, so widget create, update and
  // delete follow the dashboard edit rule: below owner and admin, only the
  // dashboard's creator. A viewer or guest who can read an Organization
  // dashboard still cannot change its widgets.
  it("does not let a viewer or guest change widgets on another user's organization dashboard", async () => {
    visibility = 'organization';
    const svc = await import('../src/services/widget.service.js');
    for (const viewer of [OTHER_VIEWER, OTHER_GUEST]) {
      expect(status(await caught(svc.updateWidget(WIDGET, { name: 'x' }, ORG, viewer)))).toBe(403);
      expect(status(await caught(svc.deleteWidget(WIDGET, ORG, viewer)))).toBe(403);
      expect(
        status(
          await caught(
            svc.createWidget(
              DASH,
              ORG,
              {
                name: 'Added',
                widget_type: 'kpi_card',
                data_source: 'bam',
                entity: 'tasks',
                query_config: { measures: [{ field: 'id', agg: 'count' }] },
              },
              viewer,
            ),
          ),
        ),
      ).toBe(403);
    }
    expect(h.mockUpdate).not.toHaveBeenCalled();
    expect(h.mockDelete).not.toHaveBeenCalled();
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('lets the dashboard creator and an org admin change its widgets', async () => {
    visibility = 'organization';
    const written = () => {
      const obj: Record<string, unknown> = {};
      for (const m of ['set', 'where', 'values']) obj[m] = vi.fn(() => obj);
      obj.returning = vi.fn(async () => [widgetRow()]);
      return obj;
    };
    h.mockUpdate.mockImplementation(written);
    h.mockDelete.mockImplementation(written);
    const svc = await import('../src/services/widget.service.js');
    for (const viewer of [AUTHOR, ORG_ADMIN, SUPERUSER]) {
      await expect(svc.updateWidget(WIDGET, { name: 'x' }, ORG, viewer)).resolves.toMatchObject({ id: WIDGET });
      await expect(svc.deleteWidget(WIDGET, ORG, viewer)).resolves.toMatchObject({ id: WIDGET });
    }
  });

  it("leaves reports on another user's private dashboard out of the report list", async () => {
    const svc = await import('../src/services/report.service.js');
    expect(await svc.listReports(ORG, OTHER_MEMBER)).toEqual([]);
    expect(await svc.listReports(ORG, OTHER_VIEWER)).toEqual([]);
    for (const viewer of [AUTHOR, ORG_ADMIN]) {
      const list = await svc.listReports(ORG, viewer);
      expect(list.map((r) => r.id)).toEqual(['report-1']);
      expect(list[0]).not.toHaveProperty('dashboard_created_by');
    }
    visibility = 'organization';
    expect((await svc.listReports(ORG, OTHER_MEMBER)).map((r) => r.id)).toEqual(['report-1']);
  });

  it('serves a private dashboard to its author and an org admin', async () => {
    const svc = await import('../src/services/dashboard.service.js');
    for (const viewer of [AUTHOR, ORG_ADMIN]) {
      const d = await svc.getDashboard(DASH, ORG, viewer);
      expect(d.id).toBe(DASH);
      const list = await svc.listDashboards(ORG, {}, viewer);
      expect(list.map((x) => x.id)).toEqual([DASH]);
    }
  });
});
