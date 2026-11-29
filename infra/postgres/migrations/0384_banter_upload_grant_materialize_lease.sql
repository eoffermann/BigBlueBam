-- 0384_banter_upload_grant_materialize_lease.sql
-- Why: Issue #499. Posting a Banter message promoted a presigned upload's staged bytes (object
--   storage stat + copy) inside the message transaction, holding a pooled connection and the grant
--   row lock across unbounded storage calls. The promotion now runs before the transaction opens,
--   so the grant row lock no longer serializes concurrent posts of one key across the copy. A short
--   lease on the grant (token + expiry, taken in its own statement) does that instead: only the
--   lease holder may copy the staged bytes to the write-once final key, and only it may then claim
--   the grant in the message transaction.
-- Client impact: additive only (two nullable columns on banter_upload_grants).

ALTER TABLE banter_upload_grants ADD COLUMN IF NOT EXISTS materialize_lease_token uuid;
ALTER TABLE banter_upload_grants ADD COLUMN IF NOT EXISTS materialize_lease_until timestamptz;
