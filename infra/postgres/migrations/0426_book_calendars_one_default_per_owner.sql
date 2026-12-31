-- 0426_book_calendars_one_default_per_owner.sql
-- Why: Book's listCalendars gives a user a default "My Calendar" on their
--   first load by checking for an owned calendar and then inserting one.
--   Two first loads at once could both pass the check and insert two
--   default calendars, since book_calendars had only plain indexes (0036).
--   A user now has at most one default calendar per org; listCalendars
--   inserts with ON CONFLICT DO NOTHING and reads the row that landed.
-- Client impact: additive only. Production was checked read-only before
--   this was written and had no (organization_id, owner_user_id) pair with
--   more than one default calendar, so the index builds without changing
--   any row. Re-running is safe (IF NOT EXISTS).

CREATE UNIQUE INDEX IF NOT EXISTS book_calendars_one_default_per_owner_uidx
    ON book_calendars (organization_id, owner_user_id)
    WHERE is_default;
