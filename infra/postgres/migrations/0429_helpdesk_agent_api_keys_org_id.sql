-- 0429_helpdesk_agent_api_keys_org_id.sql
-- Why: a helpdesk agent key (hdag_) now names the one org it was issued
--   for, the way bbam_ API keys do. Until now a key had no org column, so
--   it counted in every org its holder belonged to. The key designates its
--   holder a helpdesk agent of that org only; helpdesk-api and the Bam API
--   compare it with the org a request acts in.
-- Client impact: additive column plus a backfill. A key whose user holds a
--   membership in exactly one live org gets that org. Nothing recorded the
--   org at mint time, so a key whose user belongs to several live orgs (or
--   none) keeps org_id NULL, works in no org, and must be re-issued with
--   `cli create-helpdesk-agent-key --org-slug <slug>`. Production was
--   checked read-only before this was written and had no helpdesk agent
--   keys at all, so nothing there is left NULL and the column becomes NOT
--   NULL. A database that still has NULL rows after the backfill keeps the
--   column nullable (a NOTICE gives the count); re-running is safe.

ALTER TABLE helpdesk_agent_api_keys
    ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES organizations(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_helpdesk_agent_api_keys_org_id
    ON helpdesk_agent_api_keys (org_id);

-- Keys whose user belongs to exactly one live org get that org.
UPDATE helpdesk_agent_api_keys k
   SET org_id = only_org.org_id
  FROM (
        SELECT m.user_id, (array_agg(m.org_id))[1] AS org_id
          FROM organization_memberships m
          JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
         GROUP BY m.user_id
        HAVING count(*) = 1
       ) only_org
 WHERE k.org_id IS NULL
   AND only_org.user_id = k.bbb_user_id;

DO $$
DECLARE
    unbound bigint;
BEGIN
    SELECT count(*) INTO unbound FROM helpdesk_agent_api_keys WHERE org_id IS NULL;
    IF unbound = 0 THEN
        ALTER TABLE helpdesk_agent_api_keys ALTER COLUMN org_id SET NOT NULL;
    ELSE
        RAISE NOTICE 'helpdesk_agent_api_keys: % key(s) left without an org; they work in no org until re-issued with --org-slug. org_id stays nullable.', unbound;
    END IF;
END $$;
