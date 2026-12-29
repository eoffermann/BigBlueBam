-- 0404_permissions_seed_actions_delta_022.sql
-- Why: Catalog delta. Seeds the five permissions the manifest generator
--   path-derives from the org invitation routes (GET /org/invitations,
--   DELETE /org/invitations/:id, GET /me/org-invitations and the accept and
--   decline actions), with their built-in group defaults: every role,
--   guests included, may list, accept and decline their own invitations;
--   only owners and admins may list and withdraw the org's invitations.
--   Keeps manifest = codegen = DB in sync.
-- Client impact: additive (five new catalog rows, 25 built-in default rows,
--   and snapshot rows for detached memberships). Re-running is safe
--   (INSERT ... ON CONFLICT).

INSERT INTO permissions (id, app, resource, verb, description, is_destructive, requires_confirmation, is_read, requires_superuser) VALUES
    ('bam.me_org_invitation.list',          'bam', 'me_org_invitation',         'list',   'bam me_org_invitation list',          false, false, true,  false),
    ('bam.me_org_invitation_accept.create', 'bam', 'me_org_invitation_accept',  'create', 'bam me_org_invitation_accept create', false, false, false, false),
    ('bam.me_org_invitation_decline.create','bam', 'me_org_invitation_decline', 'create', 'bam me_org_invitation_decline create', false, false, false, false),
    ('bam.org_invitation.list',             'bam', 'org_invitation',            'list',   'bam org_invitation list',             false, false, true,  false),
    ('bam.org_invitation.delete',           'bam', 'org_invitation',            'delete', 'bam org_invitation delete',           true,  true,  false, false)
ON CONFLICT (id) DO UPDATE SET
    app = EXCLUDED.app,
    resource = EXCLUDED.resource,
    verb = EXCLUDED.verb,
    description = EXCLUDED.description,
    is_destructive = EXCLUDED.is_destructive,
    requires_confirmation = EXCLUDED.requires_confirmation,
    is_read = EXCLUDED.is_read,
    requires_superuser = EXCLUDED.requires_superuser;

-- Built-in defaults for the five built-in groups. DO NOTHING keeps any row an
-- operator set by hand.
INSERT INTO permission_group_defaults (group_id, permission_id, granted)
SELECT v.group_id, v.permission_id, v.granted
  FROM (VALUES
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.me_org_invitation.list',           true),
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.me_org_invitation_accept.create',  true),
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.me_org_invitation_decline.create', true),
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.org_invitation.list',              true),
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.org_invitation.delete',            true),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.me_org_invitation.list',           true),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.me_org_invitation_accept.create',  true),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.me_org_invitation_decline.create', true),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.org_invitation.list',              true),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.org_invitation.delete',            true),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.me_org_invitation.list',           true),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.me_org_invitation_accept.create',  true),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.me_org_invitation_decline.create', true),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.org_invitation.list',              false),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.org_invitation.delete',            false),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.me_org_invitation.list',           true),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.me_org_invitation_accept.create',  true),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.me_org_invitation_decline.create', true),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.org_invitation.list',              false),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.org_invitation.delete',            false),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.me_org_invitation.list',           true),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.me_org_invitation_accept.create',  true),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.me_org_invitation_decline.create', true),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.org_invitation.list',              false),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.org_invitation.delete',            false)
  ) AS v(group_id, permission_id, granted)
 WHERE EXISTS (SELECT 1 FROM permissions p WHERE p.id = v.permission_id)
ON CONFLICT (group_id, permission_id) DO NOTHING;

-- Detached memberships (users with a per-account override) read only their
-- account_permissions rows, so give them snapshot rows for the five ids.
-- ON CONFLICT DO NOTHING keeps operator overrides and existing snapshots.
INSERT INTO account_permissions (user_id, scope_type, scope_id, permission_id, granted, is_snapshot, set_by, set_at, notes)
SELECT agm.user_id, agm.scope_type, agm.scope_id, pgd.permission_id, pgd.granted, true, NULL, now(),
       'built-in default added by 0404_permissions_seed_actions_delta_022'
  FROM account_group_memberships agm
  JOIN permission_group_defaults pgd ON pgd.group_id = agm.group_id
 WHERE agm.detached_at IS NOT NULL
   AND agm.group_id IN ('11111111-1111-4111-8111-111111111111',
                        '22222222-2222-4222-8222-222222222222',
                        '33333333-3333-4333-8333-333333333333',
                        '44444444-4444-4444-8444-444444444444',
                        '55555555-5555-4555-8555-555555555555')
   AND pgd.permission_id IN (
       'bam.me_org_invitation.list',
       'bam.me_org_invitation_accept.create',
       'bam.me_org_invitation_decline.create',
       'bam.org_invitation.list',
       'bam.org_invitation.delete'
   )
ON CONFLICT (user_id, scope_type, scope_id, permission_id) DO NOTHING;
