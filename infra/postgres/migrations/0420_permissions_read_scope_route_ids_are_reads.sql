-- 0420_permissions_read_scope_route_ids_are_reads.sql
-- Why: These ids gate routes that change nothing and are marked
--   readScopeAllowed, so the auth plugins let 'read' API keys call them
--   (searches, previews, dry runs, counts). Their catalog rows said
--   is_read=false, so with BBB_PERMISSIONS_ENFORCE=on the resolver's API-key
--   ceiling refused every 'read' key on them (api_key_ceiling_exceeded). The
--   manifest generator now marks an id as a read when every route that names
--   it is readScopeAllowed; this aligns the DB rows so manifest = codegen = DB.
-- Client impact: none for sessions. 'read' API keys may call these routes
--   again. Built-in group defaults are unchanged. Re-running is safe (plain
--   UPDATE).

UPDATE permissions SET is_read = true WHERE id IN (
    'bam.agent_policy_check.create',
    'bam.expertise_for_topic.create',
    'bam.visibility_can_access.create',
    'banter.feed_weight_preview.create',
    'beacon.search.create',
    'beacon.search_context.create',
    'bench.query_preview.create',
    'bench.widget_query.create',
    'blast.segment_evaluate.create',
    'blast.template_preview.create',
    'blip.watch.test',
    'bolt.ai_explain.create',
    'book.availability_meeting_time_mixed.create'
);
