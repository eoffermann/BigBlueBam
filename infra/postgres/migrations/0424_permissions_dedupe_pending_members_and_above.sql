-- 0424_permissions_dedupe_pending_members_and_above.sql
-- Why: GET /v1/dedupe-decisions/pending now runs requireOrgRole('member')
--   and requireCan('bam.dedupe_decision_pending.list')
--   (apps/api/src/routes/dedupe-decisions.routes.ts), because pending pairs
--   carry entity ids, the decider and a free-text reason. The built-in Viewer
--   group was still granted the route id, so the grant record said Viewers
--   may list pending pairs while the route refuses them. This makes the
--   record match the route. The write id (bam.dedupe_decision.create) and
--   the MCP tool ids (shared.dedupe.list_pending,
--   shared.dedupe.record_decision) already deny Viewers and Guests.
-- Client impact: none in behavior; the route already refuses Viewers. The
--   built-in Viewer default for bam.dedupe_decision_pending.list becomes
--   deny. Detached users' snapshot rows (not operator overrides) follow only
--   for that same group and id pair; other groups' rows and snapshots are
--   untouched. The factory-defaults baseline used by "Reset to defaults"
--   follows. Re-running is safe (plain UPDATEs).

-- Built-in Viewer group: the pending dedupe list is members and above.
UPDATE permission_group_defaults SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.dedupe_decision_pending.list'
   );

-- Detached memberships (users with a per-account override) read only their
-- account_permissions rows. Existing snapshot rows (not operator overrides)
-- take the group's new default, for the group and id pair changed above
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
           'bam.dedupe_decision_pending.list'
       ))
   );

-- Factory-defaults snapshot used by "Reset to defaults" in the permission
-- editor.
UPDATE permission_group_defaults_baseline
   SET granted = false
 WHERE group_id = '44444444-4444-4444-8444-444444444444'
   AND permission_id IN (
       'bam.dedupe_decision_pending.list'
   );
