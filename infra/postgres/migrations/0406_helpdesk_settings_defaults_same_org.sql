-- 0406_helpdesk_settings_defaults_same_org.sql
-- Why: A helpdesk_settings row's default project must be a project of the
--      row's own org, and its default phase a phase of that project. PATCH
--      /helpdesk/settings now checks this on write; this clears values
--      stored before that check so every row satisfies the rule.
--      Written as 0404 and renumbered to 0406 when merged with the other
--      security fixes.
-- Client impact: data fix only. Rows whose default project belongs to a
--      different org get default_project_id and default_phase_id set to
--      NULL; rows whose default phase is outside the default project (or
--      outside the org) get default_phase_id set to NULL. Ticket creation
--      then picks the org's oldest project and stores it, as it does for an
--      unset default. Re-running is a no-op.

UPDATE helpdesk_settings hs
   SET default_project_id = NULL,
       default_phase_id = NULL
  FROM projects p
 WHERE p.id = hs.default_project_id
   AND p.org_id IS DISTINCT FROM hs.org_id;

UPDATE helpdesk_settings hs
   SET default_phase_id = NULL
 WHERE hs.default_phase_id IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
         FROM phases ph
         JOIN projects p ON p.id = ph.project_id
        WHERE ph.id = hs.default_phase_id
          AND p.org_id = hs.org_id
          AND (hs.default_project_id IS NULL OR ph.project_id = hs.default_project_id)
   );
