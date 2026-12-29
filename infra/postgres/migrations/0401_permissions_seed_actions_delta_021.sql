-- 0401_permissions_seed_actions_delta_021.sql
-- Why: Catalog delta. Adds banter.channel_me.update, which the manifest
--   generator path-derives from the new PATCH /v1/channels/:id/me route (a
--   member sets their own mute / notification level for a channel). Keeps
--   manifest = codegen = DB in sync.
-- Client impact: additive (one new row). Builtin groups re-derive grants from
--   the catalog on read. The route gates on channel membership itself.
--   Re-running is safe (INSERT ... ON CONFLICT).

INSERT INTO permissions (id, app, resource, verb, description, is_destructive, requires_confirmation, is_read, requires_superuser) VALUES
    ('banter.channel_me.update', 'banter', 'channel_me', 'update', 'banter channel_me update', false, false, false, false)
ON CONFLICT (id) DO UPDATE SET
    app = EXCLUDED.app,
    resource = EXCLUDED.resource,
    verb = EXCLUDED.verb,
    description = EXCLUDED.description,
    is_destructive = EXCLUDED.is_destructive,
    requires_confirmation = EXCLUDED.requires_confirmation,
    is_read = EXCLUDED.is_read,
    requires_superuser = EXCLUDED.requires_superuser;
