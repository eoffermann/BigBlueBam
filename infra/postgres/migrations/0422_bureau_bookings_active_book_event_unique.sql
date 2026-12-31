-- 0422_bureau_bookings_active_book_event_unique.sql
-- Why: Booking create checks that no active booking in the org is already
--   anchored to a supplied book_event_id and then inserts, with no lock
--   between the two steps, so two concurrent creates could both pass the
--   check. A partial unique index makes the database refuse the second
--   active anchor; cancelled bookings stay out of it so an event can be
--   re-anchored after its booking is cancelled.
-- Client impact: additive only. A create that would add a second active
--   booking for the same Book event now gets the same 400 the existing
--   check returns. Production held no bureau_bookings rows when this was
--   written, so the index builds without conflicts.

CREATE UNIQUE INDEX IF NOT EXISTS bureau_bookings_active_book_event_uidx
    ON bureau_bookings (org_id, book_event_id)
    WHERE cancelled_at IS NULL AND book_event_id IS NOT NULL;
