// Bench dashboard visibility rule.
//
// One definition, shared by bench-api (apps/bench-api/src/lib/
// dashboard-visibility.ts: every dashboard, widget and scheduled-report
// read) and the platform visibility preflight in apps/api (can_access for
// entity_type 'bench.dashboard', which Bolt asks before it runs an
// automation on a bench event), so the two cannot drift.
//
// A dashboard's visibility is Private, Project or Organization. A Private
// dashboard is readable only by the user who created it, by the org's
// owners and admins (who may also edit and delete any dashboard), and by a
// SuperUser. Project and Organization dashboards are readable by everyone
// in the dashboard's org. The org itself is checked by the caller (every
// bench-api lookup carries organization_id; the preflight requires a
// membership in the dashboard's org).

export interface DashboardViewer {
  userId: string;
  role: string;
  isSuperuser: boolean;
}

export interface DashboardVisibilityFields {
  visibility: string | null;
  created_by: string | null;
}

export function mayReadDashboard(viewer: DashboardViewer, dashboard: DashboardVisibilityFields): boolean {
  if (viewer.isSuperuser) return true;
  if (viewer.role === 'owner' || viewer.role === 'admin') return true;
  if (dashboard.visibility !== 'private') return true;
  return !!dashboard.created_by && dashboard.created_by === viewer.userId;
}
