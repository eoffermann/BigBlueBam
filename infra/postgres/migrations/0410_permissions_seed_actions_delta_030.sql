-- 0410_permissions_seed_actions_delta_030.sql
-- Why: Catalog delta. Adds banter.user_presence.list, which the manifest
--   generator path-derives from the new GET /v1/users/presence route (bulk
--   effective presence for member lists, limited to people who share an org
--   with the caller). Keeps manifest = codegen = DB in sync.
-- Client impact: additive (one new row). Builtin groups re-derive grants from
--   the catalog on read. Re-running is safe (INSERT ... ON CONFLICT).

INSERT INTO permissions (id, app, resource, verb, description, is_destructive, requires_confirmation, is_read, requires_superuser) VALUES
    ('banter.user_presence.list', 'banter', 'user_presence', 'list', 'banter user_presence list', false, false, true, false)
ON CONFLICT (id) DO UPDATE SET
    app = EXCLUDED.app,
    resource = EXCLUDED.resource,
    verb = EXCLUDED.verb,
    description = EXCLUDED.description,
    is_destructive = EXCLUDED.is_destructive,
    requires_confirmation = EXCLUDED.requires_confirmation,
    is_read = EXCLUDED.is_read,
    requires_superuser = EXCLUDED.requires_superuser;
