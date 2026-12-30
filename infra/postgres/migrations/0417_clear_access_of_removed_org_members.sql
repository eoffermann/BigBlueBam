-- 0417_clear_access_of_removed_org_members.sql
-- Why: Removing a member from an org now also removes their project and
--      Banter channel memberships, API keys pinned to the org, and their
--      group rows and per-account permission rows inside the org. Members
--      removed before that change still carry those rows. Auth already
--      refuses them, but if such a user is added to the org again they would
--      silently get back private projects, private channels and grants that
--      the admin adding them never chose. This clears those leftovers once.
-- Client impact: none for current members. Only rows for a (user, org) pair
--      with no organization_memberships row are deleted; SuperUsers are left
--      alone. Re-running is safe: a second run finds nothing to delete.

-- Project memberships in projects of an org the user no longer belongs to.
DELETE FROM project_memberships pm
USING projects p, users u
WHERE pm.project_id = p.id
  AND u.id = pm.user_id
  AND u.is_superuser = false
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = pm.user_id AND om.org_id = p.org_id
  );

-- Banter channel memberships in channels of such an org, keeping each
-- channel's denormalized member_count in step. The outer UPDATE reads the
-- snapshot from before the CTE's DELETE, so the removed rows are
-- subtracted from the count explicitly.
WITH removed AS (
  DELETE FROM banter_channel_memberships m
  USING banter_channels c, users u
  WHERE m.channel_id = c.id
    AND u.id = m.user_id
    AND u.is_superuser = false
    AND NOT EXISTS (
      SELECT 1 FROM organization_memberships om
      WHERE om.user_id = m.user_id AND om.org_id = c.org_id
    )
  RETURNING m.channel_id
)
UPDATE banter_channels c
SET member_count = GREATEST(
  (SELECT count(*) FROM banter_channel_memberships m2 WHERE m2.channel_id = c.id)
    - (SELECT count(*) FROM removed r WHERE r.channel_id = c.id),
  0
)
WHERE c.id IN (SELECT channel_id FROM removed);

-- API keys pinned to an org their user no longer belongs to.
DELETE FROM api_keys k
USING users u
WHERE u.id = k.user_id
  AND u.is_superuser = false
  AND k.org_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = k.user_id AND om.org_id = k.org_id
  );

-- Org-scope group rows (the role) in such an org.
DELETE FROM account_group_memberships g
USING users u
WHERE u.id = g.user_id
  AND u.is_superuser = false
  AND g.scope_type = 'org'
  AND g.scope_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = g.user_id AND om.org_id = g.scope_id
  );

-- Project-scope group rows for projects of such an org.
DELETE FROM account_group_memberships g
USING projects p, users u
WHERE g.scope_type = 'project'
  AND g.scope_id = p.id
  AND u.id = g.user_id
  AND u.is_superuser = false
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = g.user_id AND om.org_id = p.org_id
  );

-- Per-account overrides and snapshots at the scope of such an org.
DELETE FROM account_permissions ap
USING users u
WHERE u.id = ap.user_id
  AND u.is_superuser = false
  AND ap.scope_type = 'org'
  AND ap.scope_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = ap.user_id AND om.org_id = ap.scope_id
  );

-- Per-account overrides and snapshots at the scope of its projects.
DELETE FROM account_permissions ap
USING projects p, users u
WHERE ap.scope_type = 'project'
  AND ap.scope_id = p.id
  AND u.id = ap.user_id
  AND u.is_superuser = false
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.user_id = ap.user_id AND om.org_id = p.org_id
  );
