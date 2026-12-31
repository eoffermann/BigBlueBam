-- 0423_permissions_read_only_mcp_tools_match_their_routes.sql
-- Why: The MCP gate checks each tool's own permission id. 27 read-only MCP
--   tools refused a role every REST route they call lets in (21 refused
--   Viewers, list_members also Members, 6 Bam resolver tools Guests): 0145
--   seeded the tool ids is_read=false and 0156 gave Guests a fixed list. No
--   route has a stricter check of its own for those roles, and each tool id
--   is used by one read-only tool and no route gate. In the other direction,
--   11 tool and route ids granted Viewers what the route refuses them
--   (requireOrgAdmin, requireOrgRole('member'), or the 'comment' project
--   level that refuses org viewers); each is listed with its route below.
-- Client impact: the built-in Viewer default becomes allow for 21 tool ids,
--   the Member default for platform.org.list_members and the Guest default
--   for 6 Bam tool ids; the REST routes still decide what the caller sees.
--   The Viewer default for the 11 ids, and the Member default for
--   bam.guest.list (requireOrgAdmin), become deny, as the routes enforced.
--   Detached users' snapshot rows (not operator overrides) follow
--   only for those same group and id pairs; other groups' rows and
--   snapshots are untouched. The factory-defaults baseline used by "Reset
--   to defaults" follows. Re-running is safe (plain UPDATEs).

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
       'platform.org.list_members'
   );

-- Built-in Viewer group: ids whose routes refuse Viewers.
--   requireOrgAdmin: GET /org/members/:userId/projects
--     (bam.org_member_project.get), GET /org/members/:userId
--     (bam.org_member.get, bam_get_org_member), GET /v1/guests (bam.guest.list).
--   requireOrgRole('member'): POST /search/saved (beacon.save.query),
--     POST /segments/:id/evaluate (blast.segment.evaluate),
--     POST /templates/:id/preview (blast.template.preview),
--     POST /versions/:id/annotations (bay.version_annotation.create).
--   The 'comment' project level, which refuses org viewers:
--     POST /tasks/:id/comments (bam.task_comment.create, and the add_comment
--     tool id bam.comment.create), PATCH and DELETE /comments/:id
--     (bam.comment.update, bam.comment.delete).
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.org_member_project.get',
       'bam.org_member.get',
       'bam.guest.list',
       'beacon.save.query',
       'blast.segment.evaluate',
       'blast.template.preview',
       'bay.version_annotation.create',
       'bam.task_comment.create',
       'bam.comment.create',
       'bam.comment.update',
       'bam.comment.delete'
   );

-- Built-in Member group: list_members (GET /org/members and
-- GET /projects/:id/members let Members in).
UPDATE permission_group_defaults SET granted = true
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'platform.org.list_members'
   );

-- Built-in Member group: GET /v1/guests runs requireOrgAdmin, so Members are
-- refused too (bam.org_member.get already denies Members).
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bam.guest.list'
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
           'bam.org_member_project.get',
           'bam.org_member.get',
           'bam.guest.list',
           'beacon.save.query',
           'blast.segment.evaluate',
           'blast.template.preview',
           'bay.version_annotation.create',
           'bam.task_comment.create',
           'bam.comment.create',
           'bam.comment.update',
           'bam.comment.delete'
       ))
    OR (agm.group_id = '33333333-3333-4333-8333-333333333333' AND ap.permission_id IN (
           'platform.org.list_members',
           'bam.guest.list'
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
       'platform.org.list_members'
   );

UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.org_member_project.get',
       'bam.org_member.get',
       'bam.guest.list',
       'beacon.save.query',
       'blast.segment.evaluate',
       'blast.template.preview',
       'bay.version_annotation.create',
       'bam.task_comment.create',
       'bam.comment.create',
       'bam.comment.update',
       'bam.comment.delete'
   );

UPDATE permission_group_defaults_baseline
   SET granted = true
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'platform.org.list_members'
   );

UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '33333333-3333-4333-8333-333333333333'
   AND permission_id IN (
       'bam.guest.list'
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
