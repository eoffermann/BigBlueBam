-- 0425_dedupe_decisions_unique_per_org.sql
-- Why: uq_dedupe_pair (0136) made (entity_type, id_a, id_b) unique across
--   every org, while every read and write of dedupe_decisions is scoped to
--   one org. A second org recording the same pair hit a unique violation
--   (a 500) instead of getting its own row, and the error told it the pair
--   was already decided somewhere else. The pair is now unique per org.
-- Client impact: additive only for callers; the uniqueness rule widens
--   from global to per org, so no existing row can violate the new index.
--   The new index is created before the old one is dropped, so the pair
--   stays unique throughout. Re-running is safe (IF NOT EXISTS / IF EXISTS).

CREATE UNIQUE INDEX IF NOT EXISTS uq_dedupe_org_pair
    ON dedupe_decisions (org_id, entity_type, id_a, id_b);

DROP INDEX IF EXISTS uq_dedupe_pair;
