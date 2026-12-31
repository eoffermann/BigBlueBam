import { eq, and, asc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { benchWidgets, benchDashboards } from '../db/schema/index.js';
import { notFound, badRequest } from '../lib/utils.js';
import { getDataSource } from '../lib/data-source-registry.js';
import * as queryService from './query.service.js';
import type { QueryConfig, QueryViewer } from './query.service.js';
import type { CacheService } from './cache.service.js';
import { mayReadDashboard, type DashboardViewer } from '../lib/dashboard-visibility.js';
import { assertMayChangeDashboard } from './dashboard.service.js';

/**
 * Creating, changing or deleting a widget changes its dashboard, so it
 * needs what editing the dashboard needs (assertMayChangeDashboard): below
 * owner and admin, only the dashboard's creator. Viewers and guests cannot
 * change widgets on a dashboard someone else created.
 */
async function mayChangeWidgetsOn(dashboardId: string, orgId: string, viewer: DashboardViewer) {
  await assertMayChangeDashboard(dashboardId, orgId, viewer.userId, viewer.role, 'edit', viewer.isSuperuser);
}

// ---------------------------------------------------------------------------
// Cache singleton — set once from server.ts after Redis is ready
// ---------------------------------------------------------------------------

let cacheService: CacheService | null = null;

export function setCacheService(svc: CacheService): void {
  cacheService = svc;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CreateWidgetInput {
  name: string;
  widget_type: string;
  data_source: string;
  entity: string;
  query_config: QueryConfig;
  viz_config?: Record<string, unknown>;
  kpi_config?: Record<string, unknown>;
  cache_ttl_seconds?: number;
}

export interface UpdateWidgetInput {
  name?: string;
  widget_type?: string;
  data_source?: string;
  entity?: string;
  query_config?: QueryConfig;
  viz_config?: Record<string, unknown>;
  kpi_config?: Record<string, unknown>;
  cache_ttl_seconds?: number | null;
}

// ---------------------------------------------------------------------------
// Create widget
// ---------------------------------------------------------------------------

export async function createWidget(
  dashboardId: string,
  orgId: string,
  input: CreateWidgetInput,
  viewer: DashboardViewer,
) {
  // Verify dashboard exists, belongs to org, and the caller may read it
  const [dash] = await db
    .select({
      id: benchDashboards.id,
      visibility: benchDashboards.visibility,
      created_by: benchDashboards.created_by,
    })
    .from(benchDashboards)
    .where(and(eq(benchDashboards.id, dashboardId), eq(benchDashboards.organization_id, orgId)))
    .limit(1);

  if (!dash || !mayReadDashboard(viewer, dash)) throw notFound('Dashboard not found');
  // Adding a widget changes the dashboard: the dashboard edit rule applies.
  await mayChangeWidgetsOn(dashboardId, orgId, viewer);

  // Verify data source exists
  const source = getDataSource(input.data_source, input.entity);
  if (!source) throw badRequest(`Unknown data source: ${input.data_source}.${input.entity}`);

  const [widget] = await db
    .insert(benchWidgets)
    .values({
      dashboard_id: dashboardId,
      name: input.name,
      widget_type: input.widget_type,
      data_source: input.data_source,
      entity: input.entity,
      query_config: input.query_config,
      viz_config: input.viz_config ?? {},
      kpi_config: input.kpi_config,
      cache_ttl_seconds: input.cache_ttl_seconds,
    })
    .returning();

  return widget!;
}

// ---------------------------------------------------------------------------
// List widgets (optionally scoped to a dashboard)
// ---------------------------------------------------------------------------

export async function listWidgets(orgId: string, viewer: DashboardViewer, dashboardId?: string) {
  const conditions = [eq(benchDashboards.organization_id, orgId)];
  if (dashboardId) {
    conditions.push(eq(benchWidgets.dashboard_id, dashboardId));
  }

  const rows = await db
    .select({
      id: benchWidgets.id,
      name: benchWidgets.name,
      widget_type: benchWidgets.widget_type,
      data_source: benchWidgets.data_source,
      entity: benchWidgets.entity,
      query_config: benchWidgets.query_config,
      dashboard_id: benchWidgets.dashboard_id,
      dashboard_name: benchDashboards.name,
      dashboard_visibility: benchDashboards.visibility,
      dashboard_created_by: benchDashboards.created_by,
      created_at: benchWidgets.created_at,
      updated_at: benchWidgets.updated_at,
    })
    .from(benchWidgets)
    .innerJoin(benchDashboards, eq(benchWidgets.dashboard_id, benchDashboards.id))
    .where(and(...conditions))
    .orderBy(asc(benchDashboards.name), asc(benchWidgets.created_at));

  // Widgets on another user's Private dashboard are not listed.
  return rows
    .filter((r) => mayReadDashboard(viewer, { visibility: r.dashboard_visibility, created_by: r.dashboard_created_by }))
    .map(({ dashboard_visibility: _v, dashboard_created_by: _c, ...widget }) => widget);
}

// ---------------------------------------------------------------------------
// Get widget
// ---------------------------------------------------------------------------

/**
 * Load a widget inside the caller's org, on a dashboard the caller may read.
 * There is deliberately no org-less lookup: a widget belongs to an org
 * through its dashboard, and a widget in another org, or on another user's
 * Private dashboard, is reported as not found.
 */
export async function getWidget(id: string, orgId: string, viewer: DashboardViewer) {
  if (!orgId) throw notFound('Widget not found');
  const query = db
    .select({
      widget: benchWidgets,
      dashboard_visibility: benchDashboards.visibility,
      dashboard_created_by: benchDashboards.created_by,
    })
    .from(benchWidgets)
    .innerJoin(benchDashboards, eq(benchWidgets.dashboard_id, benchDashboards.id))
    .where(and(eq(benchWidgets.id, id), eq(benchDashboards.organization_id, orgId)))
    .limit(1);

  const [row] = await query;
  if (!row) throw notFound('Widget not found');
  // A widget is as visible as its dashboard (lib/dashboard-visibility.ts).
  if (
    !mayReadDashboard(viewer, {
      visibility: row.dashboard_visibility,
      created_by: row.dashboard_created_by,
    })
  ) {
    throw notFound('Widget not found');
  }
  return row.widget;
}

// ---------------------------------------------------------------------------
// Update widget
// ---------------------------------------------------------------------------

export async function updateWidget(
  id: string,
  input: UpdateWidgetInput,
  orgId: string,
  viewer: DashboardViewer,
) {
  // Verify widget belongs to caller's org, on a dashboard it may read and
  // change (the dashboard edit rule).
  const current = await getWidget(id, orgId, viewer);
  await mayChangeWidgetsOn(current.dashboard_id, orgId, viewer);
  if (input.data_source && input.entity) {
    const source = getDataSource(input.data_source, input.entity);
    if (!source) throw badRequest(`Unknown data source: ${input.data_source}.${input.entity}`);
  }

  const updateData: Record<string, unknown> = { updated_at: new Date() };
  if (input.name !== undefined) updateData.name = input.name;
  if (input.widget_type !== undefined) updateData.widget_type = input.widget_type;
  if (input.data_source !== undefined) updateData.data_source = input.data_source;
  if (input.entity !== undefined) updateData.entity = input.entity;
  if (input.query_config !== undefined) updateData.query_config = input.query_config;
  if (input.viz_config !== undefined) updateData.viz_config = input.viz_config;
  if (input.kpi_config !== undefined) updateData.kpi_config = input.kpi_config;
  if (input.cache_ttl_seconds !== undefined) updateData.cache_ttl_seconds = input.cache_ttl_seconds;

  const [updated] = await db
    .update(benchWidgets)
    .set(updateData)
    .where(eq(benchWidgets.id, id))
    .returning();

  if (!updated) throw notFound('Widget not found');

  // Invalidate cached query result when widget config changes
  if (cacheService) {
    await cacheService.invalidateWidget(orgId, id);
  }

  return updated;
}

// ---------------------------------------------------------------------------
// Delete widget
// ---------------------------------------------------------------------------

export async function deleteWidget(id: string, orgId: string, viewer: DashboardViewer) {
  // Verify widget belongs to caller's org, on a dashboard it may read and
  // change (the dashboard edit rule).
  const current = await getWidget(id, orgId, viewer);
  await mayChangeWidgetsOn(current.dashboard_id, orgId, viewer);
  const [deleted] = await db
    .delete(benchWidgets)
    .where(eq(benchWidgets.id, id))
    .returning({ id: benchWidgets.id });

  if (!deleted) throw notFound('Widget not found');
  if (cacheService) {
    await cacheService.invalidateWidget(orgId, id);
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// Execute widget query (with Redis cache)
// ---------------------------------------------------------------------------

export async function executeWidgetQuery(
  id: string,
  orgId: string,
  viewer: QueryViewer,
  dateRangeOverride?: queryService.DateRange,
) {
  // Org and dashboard visibility check first: nothing below (cache included)
  // runs for a widget outside the caller's org or on a dashboard it may not
  // read.
  const widget = await getWidget(id, orgId, viewer);

  const baseConfig = widget.query_config as QueryConfig;
  // A per-request date range (from the dashboard date-range picker) overrides
  // whatever range the widget was saved with. When one is supplied we must NOT
  // use the widget-level cache (which holds the result for the saved range);
  // the underlying query.service still applies its own date-range-aware
  // ad-hoc cache.
  const hasOverride = !!(dateRangeOverride && (dateRangeOverride.preset || dateRangeOverride.start || dateRangeOverride.end));
  const config: QueryConfig = hasOverride
    ? { ...baseConfig, date_range: dateRangeOverride }
    : baseConfig;

  // Check cache first (only when running the widget's own saved configuration).
  // The scope keeps per-viewer results apart when the source has a row rule.
  const scope = queryService.cacheScopeFor(widget.data_source, widget.entity, viewer);
  if (cacheService && !hasOverride) {
    const cached = await cacheService.get(orgId, id, scope);
    if (cached) {
      return { ...(cached as Record<string, unknown>), cached: true };
    }
  }

  const result = await queryService.executeQuery(
    widget.data_source,
    widget.entity,
    config,
    orgId,
    viewer,
  );

  // Store in cache using the widget's configured TTL (only the un-overridden run)
  if (cacheService && !hasOverride) {
    const ttl = widget.cache_ttl_seconds ?? undefined;
    await cacheService.set(orgId, id, scope, result, ttl);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Force-refresh widget query (invalidate cache, then re-execute)
// ---------------------------------------------------------------------------

export async function refreshWidgetQuery(id: string, orgId: string, viewer: QueryViewer) {
  // Org and dashboard visibility check before touching the cache.
  const widget = await getWidget(id, orgId, viewer);
  const scope = queryService.cacheScopeFor(widget.data_source, widget.entity, viewer);
  if (cacheService) {
    await cacheService.invalidateWidget(orgId, id);
  }
  // Re-execute without cache
  const result = await queryService.executeQuery(
    widget.data_source,
    widget.entity,
    widget.query_config as QueryConfig,
    orgId,
    viewer,
  );
  // Re-populate cache
  if (cacheService) {
    const ttl = widget.cache_ttl_seconds ?? undefined;
    await cacheService.set(orgId, id, scope, result, ttl);
  }
  return result;
}
