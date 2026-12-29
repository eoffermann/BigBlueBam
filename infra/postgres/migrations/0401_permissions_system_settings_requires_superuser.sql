-- 0401_permissions_system_settings_requires_superuser.sql
-- Why: The platform system-settings routes (GET/PUT /system-settings[/:key],
--   POST /system-settings/smtp/test, POST /system-settings/password_policy/preview)
--   are SuperUser-only and now enforce that with requirePlatformSuperuser. Their
--   catalog rows still said requires_superuser=false, so under
--   BBB_PERMISSIONS_ENFORCE=on the resolver would have granted them through the
--   builtin Owner group. Flip the flag so manifest = codegen = DB agree.
-- Client impact: none for SuperUsers. Non-SuperUsers were already refused by the
--   route guard; this aligns the catalog. Re-running is safe (plain UPDATE).

UPDATE permissions SET requires_superuser = true WHERE id IN (
    'bam.system_setting.list',
    'bam.system_setting.get',
    'bam.system_setting.update',
    'bam.system_setting_smtp_test.create',
    'bam.system_setting_password_policy_preview.create'
);
