-- role-grant-review.sql
--
-- Read-only review of role grants made before the org role and project role
-- checks were tightened. Run it once after that release is deployed and
-- review each row with the org's owner; it changes nothing.
--
--   docker compose exec -T postgres psql -U bigbluebam -d bigbluebam \
--     -f - < scripts/audit/role-grant-review.sql
--
-- What each section lists:
--   1. Service accounts whose org role or key scope is above what their
--      creator could hand out today: the creator's current org role is below
--      the account's role, the creator is a viewer or guest, the creator has
--      left the org, or the key has admin scope and the creator is not an
--      owner. Disable or re-create these (DELETE /auth/service-accounts/:id
--      from an org admin, or the Service Accounts settings screen).
--   2. Project memberships held by someone with no role in the project's org.
--      Nobody outside an org should be in its projects. The org's own member
--      routes do not reach people outside the org, so after review a
--      SuperUser removes each row directly:
--        DELETE FROM project_memberships WHERE id = '<membership_id>';
--   3. Every project membership held by an org guest, for review against the
--      guest's invitation. Guests may only be in projects of the org that
--      invited them, as members, and only where an org admin placed them.
--      Remove unwanted ones with DELETE /org/members/:userId/projects/:projectId
--      as an org admin (People > the guest > Projects).

\echo '1. Service accounts above their creator''s current limits'
WITH role_rank(role, r) AS (
  VALUES ('guest', 0), ('viewer', 1), ('member', 2), ('admin', 3), ('owner', 4)
)
SELECT
  svc.id            AS service_account_id,
  svc.display_name  AS service_account,
  svc.org_id,
  svc_g.legacy_role AS account_role,
  k.scope           AS key_scope,
  creator.id        AS creator_id,
  creator.email     AS creator_email,
  COALESCE(cr_g.legacy_role, '(not in this org)') AS creator_role_now
FROM users svc
JOIN account_group_memberships svc_m
  ON svc_m.user_id = svc.id AND svc_m.scope_type = 'org' AND svc_m.scope_id = svc.org_id
JOIN permission_groups svc_g ON svc_g.id = svc_m.group_id
LEFT JOIN users creator ON creator.id = svc.created_by
LEFT JOIN account_group_memberships cr_m
  ON cr_m.user_id = svc.created_by AND cr_m.scope_type = 'org' AND cr_m.scope_id = svc.org_id
LEFT JOIN permission_groups cr_g ON cr_g.id = cr_m.group_id
LEFT JOIN role_rank sr ON sr.role = svc_g.legacy_role
LEFT JOIN role_rank cr ON cr.role = cr_g.legacy_role
LEFT JOIN LATERAL (
  SELECT ak.scope
    FROM api_keys ak
   WHERE ak.user_id = svc.id AND ak.rotated_at IS NULL
   ORDER BY ak.created_at DESC
   LIMIT 1
) k ON true
WHERE svc.kind = 'service'
  AND svc.disabled_at IS NULL
  AND COALESCE(creator.is_superuser, false) = false
  AND (
       cr.r IS NULL
    OR sr.r IS NULL
    OR sr.r > cr.r
    OR cr.role IN ('viewer', 'guest')
    OR (k.scope = 'admin' AND cr.role <> 'owner')
  )
ORDER BY svc.org_id, svc.display_name;

\echo '2. Project memberships held by someone with no role in the project''s org'
SELECT
  pm.id    AS membership_id,
  pm.project_id,
  p.name   AS project,
  p.org_id AS project_org_id,
  pm.user_id,
  u.email,
  pm.role  AS project_role,
  pm.joined_at
FROM project_memberships pm
JOIN projects p ON p.id = pm.project_id
JOIN users u ON u.id = pm.user_id
WHERE u.is_superuser = false
  AND NOT EXISTS (
    SELECT 1
      FROM account_group_memberships m
     WHERE m.user_id = pm.user_id
       AND m.scope_type = 'org'
       AND m.scope_id = p.org_id
  )
ORDER BY p.org_id, p.name, u.email;

\echo '3. Project memberships held by org guests'
SELECT
  pm.id    AS membership_id,
  pm.project_id,
  p.name   AS project,
  p.org_id AS project_org_id,
  pm.user_id,
  u.email,
  pm.role  AS project_role,
  pm.joined_at
FROM project_memberships pm
JOIN projects p ON p.id = pm.project_id
JOIN users u ON u.id = pm.user_id
JOIN account_group_memberships m
  ON m.user_id = pm.user_id AND m.scope_type = 'org' AND m.scope_id = p.org_id
JOIN permission_groups g ON g.id = m.group_id
WHERE g.legacy_role = 'guest'
ORDER BY p.org_id, p.name, u.email;
