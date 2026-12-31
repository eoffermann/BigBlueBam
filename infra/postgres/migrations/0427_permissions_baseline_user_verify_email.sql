-- 0427_permissions_baseline_user_verify_email.sql
-- Why: 0416 added the catalog id bam.user_verify_email.create and its five
--   built-in group defaults but no permission_group_defaults_baseline rows,
--   so "Reset to defaults" in the permission editor had no factory value to
--   restore for it. This copies the baseline from the built-in defaults for
--   that id. check:permission-grants now fails on any built-in default row
--   without a baseline row.
-- Client impact: additive only. Adds five baseline rows; live defaults and
--   account permissions are untouched. Re-running is safe (ON CONFLICT DO
--   NOTHING).

INSERT INTO permission_group_defaults_baseline (group_id, permission_id, granted)
SELECT pgd.group_id, pgd.permission_id, pgd.granted
  FROM permission_group_defaults pgd
 WHERE pgd.permission_id = 'bam.user_verify_email.create'
   AND pgd.group_id IN ('11111111-1111-4111-8111-111111111111',
                        '22222222-2222-4222-8222-222222222222',
                        '33333333-3333-4333-8333-333333333333',
                        '44444444-4444-4444-8444-444444444444',
                        '55555555-5555-4555-8555-555555555555')
ON CONFLICT (group_id, permission_id) DO NOTHING;
