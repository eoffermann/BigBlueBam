-- 0412_api_keys_minted_by.sql
-- Why: Records who minted an API key when it was not the key's own user (an
--   org admin minting a key for a member). The auth plugin pins such a key to
--   api_keys.org_id and never grants it SuperUser powers, even if its user is
--   promoted to SuperUser later. No foreign key on purpose: removing the
--   minter's users row must not clear the marker.
-- Client impact: additive only (nullable column, NULL for every existing key).

ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS minted_by uuid;
