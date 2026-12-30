-- 0421_permissions_grants_match_admin_and_run_history_rules.sql
-- Why: Two sets of routes are stricter in the code than their built-in
--   defaults said. Bearing period writes and Bench scheduled-report writes
--   are org-admin only (requireOrgRole('admin') in
--   apps/bearing-api/src/routes/periods.ts and
--   apps/bench-api/src/routes/reports.routes.ts), but the Member group was
--   granted them. Bolt run history (execution lists and detail, event trace,
--   recent events) is members and above (requireRunHistoryRole in
--   apps/bolt-api/src/lib/automation-access.ts), but the Viewer group was
--   granted it. This makes the grant record match the shipped routes.
-- Client impact: none in behavior; the routes already refused these roles.
--   The built-in Member default becomes deny for the nine period and report
--   ids, and the built-in Viewer default becomes deny for the five Bolt run
--   history ids. Detached users' snapshot rows (not operator overrides) and
--   the factory-defaults baseline used by "Reset to defaults" follow. Other
--   groups' rows are unchanged. Re-running is safe (plain UPDATEs).

-- Built-in Member group: Bearing period and Bench report writes.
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

-- Built-in Viewer group: Bolt run history.
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bolt.execution.list',
       'bolt.execution.get',
       'bolt.automation_execution.get',
       'bolt.event_trace.get',
       'bolt.event_recent.list'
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
       'bench.report_send_now.create',
       'bolt.execution.list',
       'bolt.execution.get',
       'bolt.automation_execution.get',
       'bolt.event_trace.get',
       'bolt.event_recent.list'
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

UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bolt.execution.list',
       'bolt.execution.get',
       'bolt.automation_execution.get',
       'bolt.event_trace.get',
       'bolt.event_recent.list'
   );
