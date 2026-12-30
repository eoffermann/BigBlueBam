-- 0412_api_keys_key_lookup.sql
-- Why: API keys were found by key_prefix = the first 8 characters of the
--      token. Every service-account token starts with 'bbam_svc_', so every
--      service key shared one prefix bucket and the services either checked
--      only one row (other service accounts got 401) or ran many Argon2
--      checks per request. key_lookup holds the SHA-256 of the full token, so
--      each token matches exactly one row. Keys minted before this column
--      keep authenticating through the old prefix bucket and get key_lookup
--      filled in on their first successful use (a backfill needs the token).
-- Client impact: additive only. Releases that predate this file ignore the
--      column; new keys still store key_prefix, so older releases keep
--      finding them through the prefix bucket.

ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS key_lookup varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_lookup_idx
    ON api_keys (key_lookup)
    WHERE key_lookup IS NOT NULL;
