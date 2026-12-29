-- 0403_org_member_invitations.sql
-- Why: Adding an existing account to an org needs the invitee's acceptance.
--      Inviting an email that already has an account now records a pending
--      invitation here instead of writing organization_memberships; the
--      invitee accepts or declines it while signed in, and only acceptance
--      creates the membership. Written as 0410 and renumbered to 0403
--      when merged with the other security fixes.
-- Client impact: additive only (one new table; no existing table touched).
--
-- No RLS policy on purpose: the invitee reads their own invitations while
-- their active org is a different one, so an org_id policy would hide them.
-- Every query in the api scopes by user_id (invitee) or org_id (admin).

CREATE TABLE IF NOT EXISTS org_member_invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         varchar(20) NOT NULL DEFAULT 'member'
                 CHECK (role IN ('member', 'admin', 'viewer')),
  project_ids  uuid[] NOT NULL DEFAULT '{}',
  invited_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  declined_at  timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS org_member_invitations_org_user_idx
  ON org_member_invitations (org_id, user_id);

CREATE INDEX IF NOT EXISTS org_member_invitations_user_id_idx
  ON org_member_invitations (user_id);
