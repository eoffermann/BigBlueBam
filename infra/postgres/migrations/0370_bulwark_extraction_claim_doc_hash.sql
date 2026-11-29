-- 0370_bulwark_extraction_claim_doc_hash.sql
-- Why: the extraction claim (0366) was keyed on the contract only, so a re-extract of a NEW
--   version of the contract's Bin asset that arrived while an older version's run held the claim
--   was answered in_progress, reported as job success, and dropped; the old run then wrote
--   extraction_status 'extracted' with the superseded hash (#436). The claim now records the hash
--   of the document it is extracting, so a call for a different document is told to retry later.
-- Client impact: additive only. One nullable column on bulwark_contracts; NULL when unclaimed.

ALTER TABLE bulwark_contracts ADD COLUMN IF NOT EXISTS extraction_claim_doc_hash varchar(64);
