-- 0409_beacon_entries_slug_per_org.sql
-- Why: Beacon slugs identify an article inside one organization. A single
--      global UNIQUE (slug) let one org's titles block the same slug in every
--      other org and made slug lookups span orgs. Uniqueness moves to
--      (organization_id, slug), and every slug lookup in beacon-api now
--      filters on the caller's org.
--      Written as 0412 and renumbered to 0409 when merged with the other
--      security fixes.
-- Client impact: NOT rollback-safe for beacon-api. Two orgs may now hold the
--      same slug; existing rows are unchanged (they were globally unique, so
--      they already satisfy the per-org key).
--      Deploy order: run migrate before (or with) the beacon-api release that
--      ships this file. That release names no ON CONFLICT target on beacon
--      inserts, so it also works while 0409 is still pending; until 0409 runs,
--      an upsert whose slug is held by another org gets 409 SLUG_UNAVAILABLE.
--      Rollback: once 0409 has run, do NOT roll beacon-api back to a release
--      older than this one. Older releases insert with ON CONFLICT (slug),
--      which needs the global key this file drops, so every create through
--      POST /v1/entries/upsert (MCP beacon_upsert_by_slug, the gilligan
--      seeder) fails with 500. Roll forward instead.

-- 1. Add the per-org unique index first, so the table is never without a
--    uniqueness guarantee on slug.
CREATE UNIQUE INDEX IF NOT EXISTS beacon_entries_org_slug_key
    ON beacon_entries (organization_id, slug);

-- 2. Drop the global unique constraint on slug alone, whatever it is named.
--    Safe to re-run: once it is gone the loop finds nothing.
DO $$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT con.conname
        FROM pg_constraint con
        JOIN pg_attribute att
          ON att.attrelid = con.conrelid
         AND att.attnum = ANY (con.conkey)
        WHERE con.conrelid = 'beacon_entries'::regclass
          AND con.contype = 'u'
          AND array_length(con.conkey, 1) = 1
          AND att.attname = 'slug'
    LOOP
        EXECUTE format('ALTER TABLE beacon_entries DROP CONSTRAINT IF EXISTS %I', c.conname);
    END LOOP;
END $$;
