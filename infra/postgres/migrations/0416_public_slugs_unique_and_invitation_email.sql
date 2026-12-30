-- 0416_public_slugs_unique_and_invitation_email.sql
-- Why: (1) Public booking pages (/meet/<slug>) and forms (/forms/<slug>) are
--      looked up by slug alone, but slugs were only unique per org, so two
--      orgs could hold the same slug and the public link could resolve to
--      either one. Slugs become unique across all orgs; book-api and
--      blank-api check this on create and update and answer 409 when a slug
--      is taken. (2) Org invitations to an existing account now record the
--      address they were sent to (org_member_invitations.invited_email), and
--      only an account whose current, confirmed address is that address may
--      answer them. Accounts created by an invitation that never set a
--      password have not confirmed their address yet. (3) Catalog delta:
--      bam.user_verify_email.create, path-derived from the new SuperUser
--      route POST /superuser/users/:id/verify-email (confirm an address by
--      hand on installs without email delivery). SuperUser-only, so every
--      built-in group gets an explicit `false` default.
-- Client impact: (1) additive constraint. Any existing cross-org duplicates
--      are renamed first so the index can be built: the oldest row keeps the
--      slug, every later row gets "-<first 12 hex of its id>" appended (its
--      public link changes; a NOTICE names each renamed row). (2) additive
--      column, back-filled from the invitee's current address; passwordless
--      invite-created accounts are marked unconfirmed until they redeem
--      their onboarding link. Safe to re-run: every step is guarded or
--      finds nothing the second time.

-- 1. Booking pages: rename later duplicates of a slug.
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT id, slug
        FROM (
            SELECT id, slug,
                   row_number() OVER (PARTITION BY slug ORDER BY created_at, id) AS rn
            FROM book_booking_pages
        ) ranked
        WHERE rn > 1
    LOOP
        UPDATE book_booking_pages
           SET slug = left(r.slug, 47) || '-' || left(replace(r.id::text, '-', ''), 12),
               updated_at = now()
         WHERE id = r.id;
        RAISE NOTICE '0416: booking page % slug "%" was also used by another page; renamed', r.id, r.slug;
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS book_booking_pages_slug_key
    ON book_booking_pages (slug);

-- 2. Forms: same treatment.
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT id, slug
        FROM (
            SELECT id, slug,
                   row_number() OVER (PARTITION BY slug ORDER BY created_at, id) AS rn
            FROM blank_forms
        ) ranked
        WHERE rn > 1
    LOOP
        UPDATE blank_forms
           SET slug = left(r.slug, 47) || '-' || left(replace(r.id::text, '-', ''), 12),
               updated_at = now()
         WHERE id = r.id;
        RAISE NOTICE '0416: form % slug "%" was also used by another form; renamed', r.id, r.slug;
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS blank_forms_slug_key
    ON blank_forms (slug);

-- 3. Invitations remember the address they were sent to.
ALTER TABLE org_member_invitations
    ADD COLUMN IF NOT EXISTS invited_email varchar(320);

UPDATE org_member_invitations i
   SET invited_email = lower(u.email)
  FROM users u
 WHERE u.id = i.user_id
   AND i.invited_email IS NULL;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'org_member_invitations'
           AND column_name = 'invited_email'
           AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE org_member_invitations ALTER COLUMN invited_email SET NOT NULL;
    END IF;
END $$;

-- 4. An account created by an invitation that never redeemed its onboarding
--    link (no password yet) has not shown it receives mail at its address.
--    Redeeming the link sets email_verified back to true.
UPDATE users
   SET email_verified = false
 WHERE password_hash IS NULL
   AND email_verified = true
   AND pending_email IS NULL;

-- 5. Catalog: the SuperUser "confirm this address" action.
INSERT INTO permissions (id, app, resource, verb, description, is_destructive, requires_confirmation, is_read, requires_superuser) VALUES
    ('bam.user_verify_email.create', 'bam', 'user_verify_email', 'create', 'bam user_verify_email create', false, false, false, false)
ON CONFLICT (id) DO UPDATE SET
    app = EXCLUDED.app,
    resource = EXCLUDED.resource,
    verb = EXCLUDED.verb,
    description = EXCLUDED.description,
    is_destructive = EXCLUDED.is_destructive,
    requires_confirmation = EXCLUDED.requires_confirmation,
    is_read = EXCLUDED.is_read,
    requires_superuser = EXCLUDED.requires_superuser;

INSERT INTO permission_group_defaults (group_id, permission_id, granted)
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
