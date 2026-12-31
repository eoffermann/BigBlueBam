-- 0428_permissions_bench_mv_refresh_admin_only.sql
-- Why: POST /materialized-views/:viewName/refresh now runs
--   requireOrgRole('admin') (apps/bench-api/src/routes/materialized-views.routes.ts):
--   a REFRESH MATERIALIZED VIEW is expensive and the worker refreshes the
--   views on its own schedule. The built-in Member group was still granted
--   the route id (bench.materialized_view_refresh.create) and the MCP tool id
--   that calls the route (bench.materialized_view.refresh,
--   bench_refresh_materialized_view), so the grant record said Members may
--   refresh while the route refuses them. This makes the record match.
-- Client impact: none in behavior; the route already refuses Members. The
--   built-in Member default for the two ids becomes deny. Detached users'
--   snapshot rows (not operator overrides) follow only for that same group
--   and those ids; other groups' rows and snapshots are untouched. The
--   factory-defaults baseline used by "Reset to defaults" follows.
--   Re-running is safe (plain UPDATEs).

-- Built-in Member group: the manual materialized-view refresh is admin only.
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bench.materialized_view_refresh.create',
       'bench.materialized_view.refresh'
   );

-- Detached memberships (users with a per-account override) read only their
-- account_permissions rows. Existing snapshot rows (not operator overrides)
-- take the group's new default, for the group and id pairs changed above
-- only.
UPDATE account_permissions ap
   SET granted = pgd.granted
  FROM account_group_memberships agm
  JOIN permission_group_defaults pgd ON pgd.group_id = agm.group_id
 WHERE ap.is_snapshot = true
   AND agm.user_id = ap.user_id
   AND agm.scope_type = ap.scope_type
   AND agm.scope_id IS NOT DISTINCT FROM ap.scope_id
   AND agm.detached_at IS NOT NULL
   AND pgd.permission_id = ap.permission_id
   AND ap.granted IS DISTINCT FROM pgd.granted
   AND (
       (agm.group_id = '33333333-3333-4333-8333-333333333333' AND ap.permission_id IN (
           'bench.materialized_view_refresh.create',
           'bench.materialized_view.refresh'
       ))
   );

-- Factory-defaults snapshot used by "Reset to defaults" in the permission
-- editor.
UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bench.materialized_view_refresh.create',
       'bench.materialized_view.refresh'
   );
