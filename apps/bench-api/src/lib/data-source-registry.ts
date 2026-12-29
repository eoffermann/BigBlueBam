/**
 * Bench Data Source Registry
 *
 * Each B-product registers its queryable metrics here. This is compiled at
 * build time and ensures Bench can only query approved tables/columns.
 */

export interface MeasureDefinition {
  field: string;
  label: string;
  aggregations: ('count' | 'sum' | 'avg' | 'min' | 'max' | 'p50' | 'p90' | 'p95' | 'p99')[];
  type: 'integer' | 'numeric' | 'boolean';
  /**
   * Optional JSONB path into `field` (which must appear in the source's
   * `jsonbColumns`). Present for metrics that live inside a JSONB payload — e.g.
   * Blip telemetry — so a widget can `avg`/`p95` them without a dedicated column.
   */
  path?: string[];
  cast?: 'numeric' | 'integer' | 'bigint' | 'double' | 'boolean' | 'text' | 'timestamptz' | 'date';
}

export interface DimensionDefinition {
  field: string;
  label: string;
  type: 'categorical' | 'temporal' | 'boolean';
  /** Optional JSONB path into `field` (see MeasureDefinition.path). */
  path?: string[];
  cast?: 'numeric' | 'integer' | 'bigint' | 'double' | 'boolean' | 'text' | 'timestamptz' | 'date';
}

export interface FilterDefinition {
  field: string;
  label: string;
  operators: string[];
  type: 'string' | 'number' | 'date' | 'boolean' | 'enum';
  enumValues?: string[];
  /** Optional JSONB path into `field` (see MeasureDefinition.path). */
  path?: string[];
  cast?: 'numeric' | 'integer' | 'bigint' | 'double' | 'boolean' | 'text' | 'timestamptz' | 'date';
}

export interface JoinDefinition {
  table: string;
  alias: string;
  on: string; // SQL ON clause
  label: string;
}

export interface BenchDataSource {
  product: string;
  entity: string;
  label: string;
  description: string;
  measures: MeasureDefinition[];
  dimensions: DimensionDefinition[];
  filters: FilterDefinition[];
  baseTable: string;
  joins?: JoinDefinition[];
  /**
   * Name of the tenant-isolation column on `baseTable`. The query builder
   * always injects `<orgColumn> = $org` so a tenant can never read another
   * org's rows. Most BigBlueBam tables (bond_*, blast_*, beacon_*, and the
   * bench_mv_* materialized views) name this column `organization_id`, which
   * is the default. Bureau tables use the shorter `org_id`, so that source
   * sets `orgColumn: 'org_id'` explicitly. Any future org_id-scoped source
   * just overrides this field instead of touching query.service.ts.
   */
  orgColumn?: string;

  /**
   * For a base table that has no org column of its own: the column that points
   * at `projects.id`. The query builder then scopes rows with
   * `<column> IN (SELECT id FROM projects WHERE org_id = $org)` instead of
   * `<orgColumn> = $org`, the same way helpdesk-api scopes tickets (rows with no
   * project cannot be attributed to an org and are left out).
   */
  orgViaProjectColumn?: string;

  /**
   * Per-viewer row rule applied on top of the org filter, so a Bench query
   * returns only rows the caller is allowed to see (the owning app's read rule,
   * or the suite-wide can_access rule for helpdesk tickets). Sources without a
   * rule are org-wide in their own app too.
   */
  rowVisibility?: RowVisibilityRule;

  /**
   * Columns of type JSONB that the query builder is allowed to reach into via a
   * `path`. Any measure/dimension/filter can then target a key inside one of
   * these columns (e.g. `payload.metrics.total_processing_ms`) WITHOUT a schema
   * migration — new tracked fields are queryable the moment they arrive. Only
   * columns listed here are drillable; everything else stays plain-column only.
   */
  jsonbColumns?: string[];
}

/**
 * Row rules mirror the owning app's read rule (see the canonical copies named
 * on each kind). Change them together:
 *  - project_member: org owners/admins see every row; everyone else only rows
 *    whose project they are a member of (apps/api visibility.service.ts
 *    preflightBamTask / preflightHelpdeskTicket).
 *  - owner_only: org owners/admins see every row; other roles only rows they
 *    own (bond-api deals/contacts routes, `isRestrictedRole`).
 *  - beacon: the beacon read rule in apps/beacon-api/src/lib/beacon-access.ts
 *    (Public/Organization: everyone; Private: owner or creator; Project: owner,
 *    creator, no project, or a member of the project). Admins get no extra
 *    reach there, so they get none here.
 * SuperUsers see every row for every kind.
 */
export type RowVisibilityRule =
  | { kind: 'project_member'; projectColumn: string }
  | { kind: 'owner_only'; ownerColumn: string }
  | { kind: 'beacon' };

/** Default tenant-isolation column when a source doesn't override `orgColumn`. */
export const DEFAULT_ORG_COLUMN = 'organization_id';

const DATA_SOURCES: BenchDataSource[] = [
  // ── Bam (Project Management) ──────────────────────────────────
  {
    product: 'bam',
    entity: 'tasks',
    label: 'Tasks',
    description: 'Bam project tasks with state, priority, and story points',
    baseTable: 'tasks',
    // The tasks table isolates by `org_id` (not the default `organization_id`),
    // and uses `state_id` (FK to task_states), not a `state` enum column. There
    // is no `task_type` column. The prior declaration 500'd every bam.tasks
    // query (PostgresError 42703) — see fix in this commit.
    orgColumn: 'org_id',
    rowVisibility: { kind: 'project_member', projectColumn: 'project_id' },
    measures: [
      { field: 'id', label: 'Task Count', aggregations: ['count'], type: 'integer' },
      { field: 'story_points', label: 'Story Points', aggregations: ['sum', 'avg', 'min', 'max'], type: 'integer' },
    ],
    dimensions: [
      { field: 'state_id', label: 'State', type: 'categorical' },
      { field: 'priority', label: 'Priority', type: 'categorical' },
      { field: 'phase_id', label: 'Phase', type: 'categorical' },
      // Used by the "Sprint Velocity" gallery preset.
      { field: 'sprint_id', label: 'Sprint', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
      { field: 'updated_at', label: 'Updated', type: 'temporal' },
      { field: 'project_id', label: 'Project', type: 'categorical' },
      { field: 'assignee_id', label: 'Assignee', type: 'categorical' },
    ],
    filters: [
      { field: 'state_id', label: 'State', operators: ['eq', 'neq', 'in'], type: 'string' },
      { field: 'priority', label: 'Priority', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['critical', 'urgent', 'high', 'medium', 'low', 'none'] },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
      { field: 'project_id', label: 'Project', operators: ['eq', 'in'], type: 'string' },
    ],
  },

  // ── Bond (CRM) ────────────────────────────────────────────────
  {
    product: 'bond',
    entity: 'deals',
    label: 'Deals',
    description: 'Bond CRM deals with value, stage, and pipeline data',
    baseTable: 'bond_deals',
    rowVisibility: { kind: 'owner_only', ownerColumn: 'owner_id' },
    measures: [
      { field: 'id', label: 'Deal Count', aggregations: ['count'], type: 'integer' },
      { field: 'value', label: 'Deal Value', aggregations: ['sum', 'avg', 'min', 'max'], type: 'numeric' },
      { field: 'weighted_value', label: 'Weighted Value', aggregations: ['sum', 'avg'], type: 'numeric' },
    ],
    dimensions: [
      { field: 'stage_id', label: 'Stage', type: 'categorical' },
      { field: 'pipeline_id', label: 'Pipeline', type: 'categorical' },
      { field: 'owner_id', label: 'Owner', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
      { field: 'closed_at', label: 'Closed', type: 'temporal' },
    ],
    filters: [
      { field: 'pipeline_id', label: 'Pipeline', operators: ['eq', 'in'], type: 'string' },
      { field: 'closed_at', label: 'Closed', operators: ['is_null', 'is_not_null', 'gte', 'lte'], type: 'date' },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },
  {
    product: 'bond',
    entity: 'contacts',
    label: 'Contacts',
    description: 'Bond CRM contacts with lifecycle and lead scoring',
    baseTable: 'bond_contacts',
    rowVisibility: { kind: 'owner_only', ownerColumn: 'owner_id' },
    measures: [
      { field: 'id', label: 'Contact Count', aggregations: ['count'], type: 'integer' },
      { field: 'lead_score', label: 'Lead Score', aggregations: ['sum', 'avg', 'min', 'max'], type: 'integer' },
    ],
    dimensions: [
      { field: 'lifecycle_stage', label: 'Lifecycle Stage', type: 'categorical' },
      { field: 'lead_source', label: 'Lead Source', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
    ],
    filters: [
      { field: 'lifecycle_stage', label: 'Lifecycle Stage', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['subscriber', 'lead', 'marketing_qualified', 'sales_qualified', 'opportunity', 'customer', 'evangelist', 'other'] },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Blast (Email Campaigns) ───────────────────────────────────
  {
    product: 'blast',
    entity: 'campaigns',
    label: 'Campaigns',
    description: 'Blast email campaigns with delivery and engagement metrics',
    baseTable: 'blast_campaigns',
    measures: [
      { field: 'id', label: 'Campaign Count', aggregations: ['count'], type: 'integer' },
      { field: 'total_sent', label: 'Total Sent', aggregations: ['sum', 'avg'], type: 'integer' },
      { field: 'total_opened', label: 'Total Opened', aggregations: ['sum', 'avg'], type: 'integer' },
      { field: 'total_clicked', label: 'Total Clicked', aggregations: ['sum', 'avg'], type: 'integer' },
    ],
    dimensions: [
      { field: 'status', label: 'Status', type: 'categorical' },
      { field: 'sent_at', label: 'Sent At', type: 'temporal' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
    ],
    filters: [
      { field: 'status', label: 'Status', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['draft', 'scheduled', 'sending', 'sent', 'paused', 'cancelled'] },
      { field: 'sent_at', label: 'Sent', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Helpdesk ──────────────────────────────────────────────────
  {
    product: 'helpdesk',
    entity: 'tickets',
    label: 'Tickets',
    description: 'Helpdesk support tickets with priority and status',
    baseTable: 'tickets',
    // tickets has no org column; it belongs to an org through its project.
    orgViaProjectColumn: 'project_id',
    // The can_access rule (preflightHelpdeskTicket). It is stricter than the Helpdesk agent queue, which scopes tickets by
    // org only; docs/apps/bench/help.md says so.
    rowVisibility: { kind: 'project_member', projectColumn: 'project_id' },
    measures: [
      { field: 'id', label: 'Ticket Count', aggregations: ['count'], type: 'integer' },
    ],
    dimensions: [
      { field: 'status', label: 'Status', type: 'categorical' },
      { field: 'priority', label: 'Priority', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
      { field: 'resolved_at', label: 'Resolved', type: 'temporal' },
    ],
    filters: [
      { field: 'status', label: 'Status', operators: ['eq', 'neq', 'in'], type: 'string' },
      { field: 'priority', label: 'Priority', operators: ['eq', 'neq', 'in'], type: 'string' },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Beacon (Knowledge Base) ────────────────────────────────────
  {
    product: 'beacon',
    entity: 'articles',
    label: 'Knowledge Base Articles',
    description: 'Beacon knowledge base entries with status, visibility, and verification tracking',
    baseTable: 'beacon_entries',
    rowVisibility: { kind: 'beacon' },
    measures: [
      { field: 'id', label: 'Article Count', aggregations: ['count'], type: 'integer' },
      { field: 'version', label: 'Version', aggregations: ['avg', 'max'], type: 'integer' },
      { field: 'verification_count', label: 'Verification Count', aggregations: ['sum', 'avg', 'max'], type: 'integer' },
    ],
    dimensions: [
      { field: 'status', label: 'Status', type: 'categorical' },
      { field: 'visibility', label: 'Visibility', type: 'categorical' },
      { field: 'project_id', label: 'Project', type: 'categorical' },
      { field: 'owned_by', label: 'Owner', type: 'categorical' },
      { field: 'created_by', label: 'Author', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
      { field: 'updated_at', label: 'Updated', type: 'temporal' },
      { field: 'expires_at', label: 'Expires', type: 'temporal' },
    ],
    filters: [
      { field: 'status', label: 'Status', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['Draft', 'Active', 'Under Review', 'Retired'] },
      { field: 'visibility', label: 'Visibility', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['Public', 'Organization', 'Project', 'Private'] },
      { field: 'project_id', label: 'Project', operators: ['eq', 'in', 'is_null', 'is_not_null'], type: 'string' },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
      { field: 'expires_at', label: 'Expires', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Bearing (Goals & OKRs) ────────────────────────────────────
  {
    product: 'bearing',
    entity: 'goals',
    label: 'Goals',
    description: 'Bearing OKR goals with status, progress, and period tracking',
    baseTable: 'bearing_goals',
    measures: [
      { field: 'id', label: 'Goal Count', aggregations: ['count'], type: 'integer' },
      { field: 'progress', label: 'Progress', aggregations: ['avg', 'min', 'max'], type: 'numeric' },
    ],
    dimensions: [
      { field: 'status', label: 'Status', type: 'categorical' },
      { field: 'scope', label: 'Scope', type: 'categorical' },
      { field: 'period_id', label: 'Period', type: 'categorical' },
      { field: 'project_id', label: 'Project', type: 'categorical' },
      { field: 'team_name', label: 'Team', type: 'categorical' },
      { field: 'owner_id', label: 'Owner', type: 'categorical' },
      { field: 'created_at', label: 'Created', type: 'temporal' },
      { field: 'updated_at', label: 'Updated', type: 'temporal' },
    ],
    filters: [
      { field: 'status', label: 'Status', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['draft', 'active', 'at_risk', 'behind', 'on_track', 'completed', 'cancelled'] },
      { field: 'scope', label: 'Scope', operators: ['eq', 'in'], type: 'enum', enumValues: ['organization', 'team', 'project', 'individual'] },
      { field: 'period_id', label: 'Period', operators: ['eq', 'in'], type: 'string' },
      { field: 'project_id', label: 'Project', operators: ['eq', 'in', 'is_null', 'is_not_null'], type: 'string' },
      { field: 'created_at', label: 'Created', operators: ['gte', 'lte', 'between'], type: 'date' },
      { field: 'progress', label: 'Progress', operators: ['gte', 'lte', 'between'], type: 'number' },
    ],
  },

  // ── Bureau (Spatial presence) ─────────────────────────────────
  //
  // IMPORTANT (reviewers): `bureau_floor_analytics` is a NIGHTLY ROLLUP, not a
  // live feed. The `bureau.analytics.rollup` BullMQ worker writes one row per
  // (floor, day) at midnight UTC for the *previous* day, so any activity a user
  // does today (summons, knocks, bookings) only shows up in this source
  // tomorrow. A 1-day window is therefore usually blank mid-day — widgets here
  // should use a forgiving window (last_7_days). Real-time counters are NOT
  // served from this table: subscribe to the `bureau.summon.issued` Bolt event
  // instead. Do not "fix" the latency here; it is by design.
  //
  // Tenant column note: every bureau_* table (incl. this one, migration 0176)
  // uses `org_id`, NOT `organization_id`. That's why `orgColumn` is overridden
  // below — without it the query builder would emit `organization_id = $1` and
  // every Bureau widget would 42703 ("column does not exist") and return nothing.
  {
    product: 'bureau',
    entity: 'floor_analytics',
    label: 'Bureau Floor Analytics (Daily)',
    description: 'Daily per-floor utilization rollup: peak occupancy, summons, knocks, bookings. Written nightly by the bureau.analytics.rollup worker.',
    baseTable: 'bureau_floor_analytics',
    orgColumn: 'org_id',
    measures: [
      { field: 'peak_occupancy', label: 'Peak Occupancy', aggregations: ['max', 'avg', 'sum'], type: 'integer' },
      { field: 'summon_count', label: 'Summons', aggregations: ['sum', 'avg', 'max'], type: 'integer' },
      { field: 'knock_count', label: 'Knocks', aggregations: ['sum', 'avg', 'max'], type: 'integer' },
      { field: 'booking_count', label: 'Bookings', aggregations: ['sum', 'avg', 'max'], type: 'integer' },
    ],
    dimensions: [
      { field: 'floor_id', label: 'Floor', type: 'categorical' },
      { field: 'day', label: 'Day', type: 'temporal' },
    ],
    filters: [
      { field: 'floor_id', label: 'Floor', operators: ['eq', 'in'], type: 'string' },
      { field: 'day', label: 'Day', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Blip telemetry (app performance / latency / memory / thermals) ──
  // blip_entries.payload is JSONB, so device specs and every metric are reached
  // via `path` rather than dedicated columns — new tracked fields chart with no
  // migration. Isolated by org_id. The declared measures/dimensions below are the
  // common ones for the explorer UI; the query builder also accepts any other
  // payload path on the fly.
  {
    product: 'blip',
    entity: 'entries',
    label: 'App Telemetry (Blip)',
    description: 'Performance, latency, memory-pressure and thermal telemetry from instrumented apps',
    baseTable: 'blip_entries',
    orgColumn: 'org_id',
    jsonbColumns: ['payload'],
    measures: [
      { field: 'id', label: 'Report Count', aggregations: ['count'], type: 'integer' },
      { field: 'payload', path: ['metrics', 'fps'], label: 'FPS', aggregations: ['avg', 'min', 'p50', 'p95'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['metrics', 'frame_time_ms'], label: 'Frame Time (ms)', aggregations: ['avg', 'max', 'p95'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['metrics', 'total_processing_ms'], label: 'AI Total Processing (ms)', aggregations: ['avg', 'max', 'p50', 'p95', 'p99'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['metrics', 'model_runtime_ms'], label: 'AI Model Runtime (ms)', aggregations: ['avg', 'p95'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['metrics', 'model_runtime_per_chunk_ms'], label: 'AI Runtime / Chunk (ms)', aggregations: ['avg', 'p95'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['metrics', 'fbank_processing_ms'], label: 'AI FBank Processing (ms)', aggregations: ['avg', 'p95'], type: 'numeric', cast: 'numeric' },
      { field: 'payload', path: ['runtime', 'resident_memory_bytes'], label: 'Resident Memory (bytes)', aggregations: ['avg', 'max', 'p95'], type: 'numeric', cast: 'bigint' },
      { field: 'payload', path: ['runtime', 'peak_native_memory_bytes'], label: 'Peak Native Memory (bytes)', aggregations: ['max', 'avg'], type: 'numeric', cast: 'bigint' },
      { field: 'payload', path: ['metrics', 'managed_used_bytes'], label: 'Unity Managed Used (bytes)', aggregations: ['avg', 'max'], type: 'numeric', cast: 'bigint' },
      { field: 'payload', path: ['runtime', 'battery_level'], label: 'Battery Level', aggregations: ['avg', 'min'], type: 'numeric', cast: 'numeric' },
    ],
    dimensions: [
      { field: 'received_at', label: 'Received At', type: 'temporal' },
      { field: 'report_type', label: 'Report Type', type: 'categorical' },
      { field: 'platform', label: 'Platform', type: 'categorical' },
      { field: 'app_version', label: 'App Version', type: 'categorical' },
      { field: 'payload', path: ['device', 'device_model'], label: 'Device Model', type: 'categorical' },
      { field: 'payload', path: ['device', 'operating_system'], label: 'OS Version', type: 'categorical' },
      { field: 'payload', path: ['device', 'graphics_device_name'], label: 'GPU', type: 'categorical' },
      { field: 'payload', path: ['device', 'system_memory_mb'], label: 'Device RAM (MB)', type: 'categorical', cast: 'integer' },
      { field: 'payload', path: ['metrics', 'thermal_state'], label: 'Thermal State', type: 'categorical' },
      { field: 'payload', path: ['metrics', 'memory_usage'], label: 'Memory Pressure', type: 'categorical' },
      { field: 'payload', path: ['metrics', 'event'], label: 'Lifecycle Event', type: 'categorical' },
      { field: 'payload', path: ['metrics', 'backend_type'], label: 'AI Backend', type: 'categorical' },
    ],
    filters: [
      { field: 'report_type', label: 'Report Type', operators: ['eq', 'in'], type: 'string' },
      { field: 'platform', label: 'Platform', operators: ['eq', 'in'], type: 'string' },
      { field: 'app_version', label: 'App Version', operators: ['eq', 'in'], type: 'string' },
      { field: 'received_at', label: 'Received At', operators: ['gte', 'lte', 'between'], type: 'date' },
      { field: 'payload', path: ['device', 'device_model'], label: 'Device Model', operators: ['eq', 'in'], type: 'string' },
      { field: 'payload', path: ['device', 'operating_system'], label: 'OS Version', operators: ['eq', 'in'], type: 'string' },
      { field: 'payload', path: ['metrics', 'thermal_state'], label: 'Thermal State', operators: ['eq', 'in'], type: 'string' },
      { field: 'payload', path: ['metrics', 'memory_usage'], label: 'Memory Pressure', operators: ['eq', 'in'], type: 'string' },
    ],
  },

  // ── Materialized views (cross-product) ────────────────────────
  {
    product: 'bench',
    entity: 'daily_task_throughput',
    label: 'Daily Task Throughput',
    description: 'Pre-computed daily task throughput by project',
    baseTable: 'bench_mv_daily_task_throughput',
    // Per-project task counts: same rule as bam.tasks.
    rowVisibility: { kind: 'project_member', projectColumn: 'project_id' },
    // NOTE: the measure fields below match the actual MV columns (total_tasks /
    // with_state / total_points — see infra/postgres/migrations/0035_bench_tables.sql),
    // not the historical completed/in_progress/points_completed names which never
    // existed on the view. ⚠ This MV is still NOT org-isolated: it has no
    // organization_id column (it groups by project_id only), so the query builder's
    // mandatory `organization_id = $org` filter 42703s against it. Until a migration
    // rebuilds the MV with an organization_id column, widgets cannot use this source;
    // the "Daily Task Throughput" gallery preset queries bam.tasks directly instead.
    measures: [
      { field: 'total_tasks', label: 'Total Tasks', aggregations: ['sum', 'avg'], type: 'integer' },
      { field: 'with_state', label: 'Tasks With State', aggregations: ['sum', 'avg'], type: 'integer' },
      { field: 'total_points', label: 'Total Points', aggregations: ['sum', 'avg'], type: 'integer' },
    ],
    dimensions: [
      { field: 'project_id', label: 'Project', type: 'categorical' },
      { field: 'day', label: 'Day', type: 'temporal' },
    ],
    filters: [
      { field: 'project_id', label: 'Project', operators: ['eq', 'in'], type: 'string' },
      { field: 'day', label: 'Day', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },
  {
    product: 'bench',
    entity: 'pipeline_snapshot',
    label: 'Pipeline Snapshot',
    description: 'Pre-computed pipeline value by stage (Bond)',
    baseTable: 'bench_mv_pipeline_snapshot',
    measures: [
      { field: 'deal_count', label: 'Deal Count', aggregations: ['sum'], type: 'integer' },
      { field: 'total_value', label: 'Total Value', aggregations: ['sum'], type: 'numeric' },
      { field: 'weighted_value', label: 'Weighted Value', aggregations: ['sum'], type: 'numeric' },
    ],
    dimensions: [
      { field: 'stage_name', label: 'Stage', type: 'categorical' },
      { field: 'stage_type', label: 'Stage Type', type: 'categorical' },
      { field: 'pipeline_id', label: 'Pipeline', type: 'categorical' },
    ],
    filters: [
      { field: 'pipeline_id', label: 'Pipeline', operators: ['eq', 'in'], type: 'string' },
      { field: 'organization_id', label: 'Organization', operators: ['eq'], type: 'string' },
    ],
  },
  {
    product: 'bench',
    entity: 'campaign_engagement',
    label: 'Campaign Engagement',
    description: 'Pre-computed email campaign engagement rates (Blast)',
    baseTable: 'bench_mv_campaign_engagement',
    measures: [
      { field: 'total_sent', label: 'Sent', aggregations: ['sum'], type: 'integer' },
      { field: 'total_opened', label: 'Opened', aggregations: ['sum'], type: 'integer' },
      { field: 'total_clicked', label: 'Clicked', aggregations: ['sum'], type: 'integer' },
      { field: 'open_rate', label: 'Open Rate', aggregations: ['avg'], type: 'numeric' },
      { field: 'click_rate', label: 'Click Rate', aggregations: ['avg'], type: 'numeric' },
    ],
    dimensions: [
      { field: 'name', label: 'Campaign Name', type: 'categorical' },
      { field: 'sent_at', label: 'Sent At', type: 'temporal' },
    ],
    filters: [
      { field: 'organization_id', label: 'Organization', operators: ['eq'], type: 'string' },
      { field: 'sent_at', label: 'Sent', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },

  // ── Blip (Telemetry rollups) ──────────────────────────────────
  //
  // Blip does NOT point Bench at raw blip_entries (BigBlueBam_Blip_Design_Document.md
  // §13). Instead it ships two org-scoped materialized-view rollups (migration
  // 0221_blip_bench_rollups.sql), refreshed by the existing bench-mv-refresh
  // worker. Both carry an explicit org_id column, so `orgColumn` is overridden to
  // 'org_id' — without it the query builder would emit `organization_id = $org`
  // and every Blip widget would 42703 and return nothing (the
  // bench:daily_task_throughput mistake).
  {
    product: 'blip',
    entity: 'entries_rollup',
    label: 'Blip Entry Volume (Hourly)',
    description: 'Hourly telemetry entry counts per (tracked app, report type, level). Volume and rate over time, with per-level breakdown.',
    baseTable: 'blip_entries_rollup',
    orgColumn: 'org_id',
    measures: [
      { field: 'entry_count', label: 'Entry Count', aggregations: ['sum', 'count'], type: 'integer' },
    ],
    dimensions: [
      { field: 'tracked_app_id', label: 'Tracked App', type: 'categorical' },
      { field: 'report_type', label: 'Report Type', type: 'categorical' },
      { field: 'level', label: 'Level', type: 'categorical' },
      { field: 'bucket_hour', label: 'Hour', type: 'temporal' },
    ],
    filters: [
      { field: 'tracked_app_id', label: 'Tracked App', operators: ['eq', 'in'], type: 'string' },
      { field: 'report_type', label: 'Report Type', operators: ['eq', 'neq', 'in'], type: 'string' },
      { field: 'level', label: 'Level', operators: ['eq', 'neq', 'in'], type: 'enum', enumValues: ['debug', 'info', 'warn', 'error', 'fatal'] },
      { field: 'bucket_hour', label: 'Hour', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },
  {
    product: 'blip',
    entity: 'metric_rollup',
    label: 'Blip Metric Rollup (Hourly)',
    description: 'Hourly numeric-field aggregates per (tracked app, report type, field path). Precomputed percentiles (p50/p95/p99) over elapsed_ms via percentile_cont, since Bench cannot compute percentiles on the fly.',
    baseTable: 'blip_metric_rollup',
    orgColumn: 'org_id',
    measures: [
      { field: 'n', label: 'Sample Count', aggregations: ['sum', 'avg', 'max'], type: 'integer' },
      { field: 'sum', label: 'Sum', aggregations: ['sum', 'avg', 'max'], type: 'numeric' },
      { field: 'min', label: 'Min', aggregations: ['min', 'avg'], type: 'numeric' },
      { field: 'max', label: 'Max', aggregations: ['max', 'avg'], type: 'numeric' },
      { field: 'p50', label: 'p50', aggregations: ['avg', 'max'], type: 'numeric' },
      { field: 'p95', label: 'p95', aggregations: ['avg', 'max'], type: 'numeric' },
      { field: 'p99', label: 'p99', aggregations: ['avg', 'max'], type: 'numeric' },
    ],
    dimensions: [
      { field: 'tracked_app_id', label: 'Tracked App', type: 'categorical' },
      { field: 'report_type', label: 'Report Type', type: 'categorical' },
      { field: 'field_path', label: 'Field Path', type: 'categorical' },
      { field: 'bucket_hour', label: 'Hour', type: 'temporal' },
    ],
    filters: [
      { field: 'tracked_app_id', label: 'Tracked App', operators: ['eq', 'in'], type: 'string' },
      { field: 'report_type', label: 'Report Type', operators: ['eq', 'neq', 'in'], type: 'string' },
      { field: 'field_path', label: 'Field Path', operators: ['eq', 'in'], type: 'string' },
      { field: 'bucket_hour', label: 'Hour', operators: ['gte', 'lte', 'between'], type: 'date' },
    ],
  },
];

const sourceMap = new Map<string, BenchDataSource>();
for (const ds of DATA_SOURCES) {
  sourceMap.set(`${ds.product}:${ds.entity}`, ds);
}

export function listDataSources(): BenchDataSource[] {
  return DATA_SOURCES;
}

export function getDataSource(product: string, entity: string): BenchDataSource | undefined {
  return sourceMap.get(`${product}:${entity}`);
}

/**
 * The plain columns a query may name on this source: every field declared as a
 * measure, dimension or filter without a JSONB `path`. This is the column
 * allow-list; anything else on the base table (titles, bodies, descriptions)
 * stays unreachable. JSONB columns listed in `jsonbColumns` are reached only
 * through a `path`, never selected whole.
 */
export function declaredPlainFields(source: BenchDataSource): Set<string> {
  const fields = new Set<string>();
  for (const def of [...source.measures, ...source.dimensions, ...source.filters]) {
    if (!def.path || def.path.length === 0) fields.add(def.field);
  }
  return fields;
}

export function listDataSourcesByProduct(product: string): BenchDataSource[] {
  return DATA_SOURCES.filter((ds) => ds.product === product);
}
