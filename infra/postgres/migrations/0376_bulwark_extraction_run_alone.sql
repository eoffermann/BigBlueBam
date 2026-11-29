-- 0376_bulwark_extraction_run_alone.sql
-- Why: the abandoned-run streak (#452) counted every run left running when bulwark-api went away,
--   so a deploy or restart counted as a crashing document and three restarts during a long
--   extraction parked a healthy contract; one poisonous document also added a death to every
--   contract sharing its process (#463). A graceful stop now marks its runs interrupted (not
--   counted). A death of a run that shared its process with other runs cannot be pinned on it, so
--   it is not counted either: it sets this flag, the contract's next runs start only with the
--   process to themselves, and only a death while running alone counts.
-- Client impact: additive only. One boolean column on bulwark_contracts, default false.

ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_run_alone boolean NOT NULL DEFAULT false;
