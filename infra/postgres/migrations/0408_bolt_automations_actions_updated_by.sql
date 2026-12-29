-- 0408_bolt_automations_actions_updated_by.sql
-- Why: A Bolt automation's actions run with the rights of the person who last
--      wrote its trigger, conditions or actions. updated_by also moves when
--      someone only renames, enables or disables an automation, so it cannot
--      say who wrote what runs. actions_updated_by records exactly that: only
--      create, a full save that changes the trigger, conditions or actions,
--      and a version restore write it.
-- Client impact: additive only. One new nullable column on bolt_automations,
--      backfilled from the author of the latest saved version (else the
--      creator). Re-running is safe (ADD COLUMN IF NOT EXISTS, and the
--      backfill only touches rows that are still NULL).

ALTER TABLE bolt_automations
  ADD COLUMN IF NOT EXISTS actions_updated_by UUID REFERENCES users(id);

UPDATE bolt_automations a
SET actions_updated_by = COALESCE(
  (
    SELECT v.created_by
    FROM bolt_automation_versions v
    WHERE v.automation_id = a.id
    ORDER BY v.version DESC
    LIMIT 1
  ),
  a.created_by
)
WHERE a.actions_updated_by IS NULL;
