-- 0400_device_sessions.sql
-- Why: Native (mobile) clients sign in with a device Bearer token instead of a
--      cookie. A device session is a sessions row with kind = 'device' that
--      stores only the SHA-256 of its token, slides its expiry on use, and is
--      listed and revoked per device. When a device row is deleted by any path
--      (sign-out, device revoke, password change, admin sign-out-everywhere,
--      user deletion via cascade), a trigger records a tombstone so clients can
--      tell SESSION_REVOKED from SESSION_EXPIRED / INVALID_TOKEN.
--      Numbered 0400 to stay clear of unmerged branches that use 0228-0385.
-- Client impact: additive only (new nullable columns and a defaulted kind on
--      sessions; one new platform table; existing web sessions are unchanged).

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'web';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS token_hash text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_id uuid;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_name text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS platform text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS app_id text;

DO $$
BEGIN
  ALTER TABLE sessions
    ADD CONSTRAINT sessions_kind_check CHECK (kind IN ('web', 'device'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE sessions
    ADD CONSTRAINT sessions_device_fields_check CHECK (
      kind = 'web' OR (token_hash IS NOT NULL AND device_id IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_hash_uidx
  ON sessions (token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_device_id_uidx
  ON sessions (device_id) WHERE device_id IS NOT NULL;

-- Tombstones for deleted device sessions. Platform-level auth metadata keyed
-- by token hash (never the token), so deliberately no organization_id and no
-- RLS policy, like platform_backups. A row only matters until expires_at.
CREATE TABLE IF NOT EXISTS device_session_revocations (
  token_hash  text PRIMARY KEY,
  user_id     uuid,
  device_id   uuid,
  revoked_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_session_revocations_expires_at
  ON device_session_revocations (expires_at);

CREATE OR REPLACE FUNCTION record_device_session_revocation() RETURNS trigger AS $$
BEGIN
  INSERT INTO device_session_revocations (token_hash, user_id, device_id, expires_at)
  VALUES (OLD.token_hash, OLD.user_id, OLD.device_id, OLD.expires_at)
  ON CONFLICT (token_hash) DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sessions_device_revocation ON sessions;
CREATE TRIGGER sessions_device_revocation
  AFTER DELETE ON sessions
  FOR EACH ROW
  WHEN (OLD.token_hash IS NOT NULL)
  EXECUTE FUNCTION record_device_session_revocation();
