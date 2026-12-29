-- 0412_beacon_entries_slug_per_org.sql
-- Why: Beacon slugs identify an article inside one organization. A single
--      global UNIQUE (slug) let one org's titles block the same slug in every
--      other org and made slug lookups span orgs. Uniqueness moves to
--      (organization_id, slug), and every slug lookup in beacon-api now
--      filters on the caller's org.
--      Numbered 0412 to stay clear of unmerged branches that use 0228-0400.
-- Client impact: additive for readers. Two orgs may now hold the same slug;
--      existing rows are unchanged (they were globally unique, so they already
--      satisfy the per-org key).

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
