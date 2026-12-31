-- 0427_permissions_baseline_user_verify_email.sql
-- Why: 0416 added the catalog id bam.user_verify_email.create and its five
--   built-in group defaults (all false) but no
--   permission_group_defaults_baseline rows, so "Reset to defaults" in the
--   permission editor had no factory value to restore for it. This inserts
--   those factory values, as written by 0416, rather than copying the live
--   defaults, so an operator's earlier edit to a default cannot become the
--   factory value. check:permission-grants now fails on any built-in
--   default row without a baseline row of the same value.
-- Client impact: additive only. Adds five baseline rows; live defaults and
--   account permissions are untouched. Re-running is safe (ON CONFLICT DO
--   NOTHING).

INSERT INTO permission_group_defaults_baseline (group_id, permission_id, granted)
SELECT v.group_id, v.permission_id, v.granted
  FROM (VALUES
    ('11111111-1111-4111-8111-111111111111'::uuid, 'bam.user_verify_email.create', false),
    ('22222222-2222-4222-8222-222222222222'::uuid, 'bam.user_verify_email.create', false),
    ('33333333-3333-4333-8333-333333333333'::uuid, 'bam.user_verify_email.create', false),
    ('44444444-4444-4444-8444-444444444444'::uuid, 'bam.user_verify_email.create', false),
    ('55555555-5555-4555-8555-555555555555'::uuid, 'bam.user_verify_email.create', false)
  ) AS v(group_id, permission_id, granted)
 WHERE EXISTS (SELECT 1 FROM permissions p WHERE p.id = v.permission_id)
ON CONFLICT (group_id, permission_id) DO NOTHING;
