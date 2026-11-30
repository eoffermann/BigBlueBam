-- 0385_banter_attachments_thumbnail_key_idx.sql
-- Why: The worker's banter-upload-sweep asks, for every chunk of candidate keys, whether any
--   attachment names the key as its thumbnail_key (`thumbnail_key IN (...)`). There was no index
--   on that column, so each lookup scanned all of banter_message_attachments. The index is partial
--   (non-null only): thumbnail_key is deprecated and has no writer (#162), so it stays tiny, and
--   the planner still uses it for the IN lookup, which can only match non-null values.
-- Client impact: additive only (new index).

CREATE INDEX IF NOT EXISTS banter_message_attachments_thumbnail_key_idx
    ON banter_message_attachments (thumbnail_key)
    WHERE thumbnail_key IS NOT NULL;
