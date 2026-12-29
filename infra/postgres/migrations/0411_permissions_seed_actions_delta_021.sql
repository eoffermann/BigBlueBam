-- 0411_permissions_seed_actions_delta_021.sql
-- Why: Catalog delta. Seeds the five permissions the manifest generator
--   path-derives from the org invitation routes (GET /org/invitations,
--   DELETE /org/invitations/:id, GET /me/org-invitations and the accept and
--   decline actions). Keeps manifest = codegen = DB in sync.
-- Client impact: additive (five new rows). Re-running is safe
--   (INSERT ... ON CONFLICT). No builtin-group grants, matching prior deltas.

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
