/**
 * Who may read a Bench dashboard, and so its widgets.
 *
 * A dashboard's visibility is Private, Project or Organization. A Private
 * dashboard is readable only by the user who created it, by the org's
 * owners and admins (who may also edit and delete any dashboard), and by a
 * SuperUser. Project and Organization dashboards are readable by everyone
 * in the dashboard's org. The org itself is checked by the caller's query
 * (every lookup carries organization_id).
 *
 * This is the one rule for every dashboard read (list, detail, export,
 * duplicate) and every widget read or change (list, detail, run, refresh,
 * create, update, delete): a widget is as visible as its dashboard. A
 * dashboard or widget the caller may not read is reported as not found.
 *
 * The rule itself lives in @bigbluebam/shared (bench-dashboard-visibility.ts)
 * so the platform visibility preflight (can_access 'bench.dashboard', which
 * Bolt asks before running an automation on a bench event) decides exactly
 * the same way.
 */

export {
  mayReadDashboard,
  type DashboardViewer,
  type DashboardVisibilityFields,
} from '@bigbluebam/shared';
