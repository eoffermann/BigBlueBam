-- 0421_permissions_period_and_report_writes_admin_only.sql
-- Why: Bearing period writes (create, update, delete, activate, complete) and
--   Bench scheduled-report writes (create, update, delete, send now) are
--   org-admin only in the code (requireOrgRole('admin') in
--   apps/bearing-api/src/routes/periods.ts and
--   apps/bench-api/src/routes/reports.routes.ts). Their built-in defaults
--   still granted the Member group, so the grant record said Members could do
--   something every route refuses them. This records them as Owner and Admin
--   only, so the defaults, the permission editor and the routes agree.
-- Client impact: none in behavior; Members were already refused by the routes.
--   The built-in Member default for these nine ids becomes deny, as do
--   detached Members' snapshot rows (not operator overrides) and the
--   factory-defaults baseline used by "Reset to defaults". Owner, Admin,
--   Viewer and Guest rows are unchanged. Re-running is safe (plain UPDATEs).

-- Built-in Member group defaults.
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bearing.period.create',
       'bearing.period.update',
       'bearing.period.delete',
       'bearing.period_activate.create',
       'bearing.period_complete.create',
       'bench.report.create',
       'bench.report.update',
       'bench.report.delete',
       'bench.report_send_now.create'
   );

-- Detached memberships (users with a per-account override) read only their
-- account_permissions rows. Existing snapshot rows (not operator overrides)
-- for these ids take the group's new default.
UPDATE account_permissions ap
   SET granted = pgd.granted
  FROM account_group_memberships agm
  JOIN permission_group_defaults pgd ON pgd.group_id = agm.group_id
 WHERE ap.is_snapshot = true
   AND agm.user_id = ap.user_id
   AND agm.scope_type = ap.scope_type
   AND agm.scope_id IS NOT DISTINCT FROM ap.scope_id
   AND agm.detached_at IS NOT NULL
   AND agm.group_id IN ('11111111-1111-4111-8111-111111111111',
                        '22222222-2222-4222-8222-222222222222',
                        '33333333-3333-4333-8333-333333333333',
                        '44444444-4444-4444-8444-444444444444',
                        '55555555-5555-4555-8555-555555555555')
   AND pgd.permission_id = ap.permission_id
   AND ap.granted IS DISTINCT FROM pgd.granted
   AND ap.permission_id IN (
       'bearing.period.create',
       'bearing.period.update',
       'bearing.period.delete',
       'bearing.period_activate.create',
       'bearing.period_complete.create',
       'bench.report.create',
       'bench.report.update',
       'bench.report.delete',
       'bench.report_send_now.create'
   );

-- Factory-defaults snapshot used by "Reset to defaults" in the permission
-- editor.
UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bearing.period.create',
       'bearing.period.update',
       'bearing.period.delete',
       'bearing.period_activate.create',
       'bearing.period_complete.create',
       'bench.report.create',
       'bench.report.update',
       'bench.report.delete',
       'bench.report_send_now.create'
   );
