-- 0423_permissions_read_only_mcp_tools_match_their_routes.sql
-- Why: The MCP gate checks each tool's own permission id. 28 read-only MCP
--   tools refused a role that every REST route they call lets in: 22 tools
--   refused Viewers (reports, versions, goals, periods, event and action
--   catalogs, suggestions, resolvers, dedupe pending, list_members),
--   list_members also refused Members, and 6 Bam resolver tools refused
--   Guests. 0145 seeded these tool ids with is_read=false (their verb is not
--   a read verb) or 0156 gave Guests only a fixed list, so the role defaults
--   never matched the routes. Each route was checked for a stricter check of
--   its own (requireOrgRole, requireOrgAdmin, requireRunHistoryRole,
--   hand-written role checks); none refuses these roles. Each tool id is
--   used by one read-only tool and by no route gate.
-- Client impact: additive only. The built-in Viewer default becomes allow
--   for 22 tool ids, the built-in Member default for platform.org.list_members,
--   and the built-in Guest default for 6 Bam tool ids. The REST routes the
--   tools call still decide what the caller can see (project access, guest
--   project membership, document and entry access). Detached users' snapshot
--   rows (not operator overrides) follow only for those same group and id
--   pairs. Other groups' rows and snapshots are untouched. The
--   factory-defaults baseline used by "Reset to defaults" follows.
--   Re-running is safe (plain UPDATEs).

-- Built-in Viewer group: read-only MCP tools whose routes allow Viewers.
UPDATE permission_group_defaults SET granted = true
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.count_by_phrase.task',
       'bam.report.burndown',
       'bam.report.cumulative_flow',
       'bam.report.cycle_time',
       'bam.report.status_distribution',
       'bam.report.time_tracking',
       'bam.report.velocity',
       'bam.report.workload',
       'bam.sprint.report',
       'beacon.resolve.policy',
       'beacon.self.suggest',
       'beacon.self.versions',
       'bearing.risk.at',
       'bearing.self.goals',
       'bearing.self.periods',
       'bill.rate.resolve',
       'blast.unsubscribed.check',
       'bolt.self.actions',
       'bolt.self.events',
       'brief.self.versions',
       'platform.org.list_members',
       'shared.dedupe.list_pending'
   );

-- Built-in Member group: list_members (GET /org/members and
-- GET /projects/:id/members let Members in).
UPDATE permission_group_defaults SET granted = true
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'platform.org.list_members'
   );

-- Built-in Guest group: Bam resolver tools whose routes check the guest's
-- project membership.
UPDATE permission_group_defaults SET granted = true
 WHERE group_id = '55555555-5555-4555-8555-555555555555'
   AND permission_id IN (
       'bam.epics.list',
       'bam.labels.list',
       'bam.phases.list',
       'bam.sprint.list',
       'bam.states.list',
       'bam.task_by_human_id.get'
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
       (agm.group_id = '44444444-4444-4444-8444-444444444444' AND ap.permission_id IN (
           'bam.count_by_phrase.task',
           'bam.report.burndown',
           'bam.report.cumulative_flow',
           'bam.report.cycle_time',
           'bam.report.status_distribution',
           'bam.report.time_tracking',
           'bam.report.velocity',
           'bam.report.workload',
           'bam.sprint.report',
           'beacon.resolve.policy',
           'beacon.self.suggest',
           'beacon.self.versions',
           'bearing.risk.at',
           'bearing.self.goals',
           'bearing.self.periods',
           'bill.rate.resolve',
           'blast.unsubscribed.check',
           'bolt.self.actions',
           'bolt.self.events',
           'brief.self.versions',
           'platform.org.list_members',
           'shared.dedupe.list_pending'
       ))
    OR (agm.group_id = '33333333-3333-4333-8333-333333333333' AND ap.permission_id IN (
           'platform.org.list_members'
       ))
    OR (agm.group_id = '55555555-5555-4555-8555-555555555555' AND ap.permission_id IN (
           'bam.epics.list',
           'bam.labels.list',
           'bam.phases.list',
           'bam.sprint.list',
           'bam.states.list',
           'bam.task_by_human_id.get'
       ))
   );

-- Factory-defaults snapshot used by "Reset to defaults" in the permission
-- editor.
UPDATE permission_group_defaults_baseline
   SET granted = true
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.count_by_phrase.task',
       'bam.report.burndown',
       'bam.report.cumulative_flow',
       'bam.report.cycle_time',
       'bam.report.status_distribution',
       'bam.report.time_tracking',
       'bam.report.velocity',
       'bam.report.workload',
       'bam.sprint.report',
       'beacon.resolve.policy',
       'beacon.self.suggest',
       'beacon.self.versions',
       'bearing.risk.at',
       'bearing.self.goals',
       'bearing.self.periods',
       'bill.rate.resolve',
       'blast.unsubscribed.check',
       'bolt.self.actions',
       'bolt.self.events',
       'brief.self.versions',
       'platform.org.list_members',
       'shared.dedupe.list_pending'
   );

UPDATE permission_group_defaults_baseline
   SET granted = true
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'platform.org.list_members'
   );

UPDATE permission_group_defaults_baseline
   SET granted = true
 WHERE group_id = '55555555-5555-4555-8555-555555555555'
   AND permission_id IN (
       'bam.epics.list',
       'bam.labels.list',
       'bam.phases.list',
       'bam.sprint.list',
       'bam.states.list',
       'bam.task_by_human_id.get'
   );
