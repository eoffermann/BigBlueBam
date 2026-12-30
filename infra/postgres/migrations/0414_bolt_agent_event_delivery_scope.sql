-- 0414_bolt_agent_event_delivery_scope.sql
-- Why: (1) An agent webhook delivery should only ever be sent to the URL the
--      runner had when the event was delivered. target_url records that URL
--      on each delivery row; the dispatcher and the redeliver endpoint refuse
--      to send a row to a different URL configured later. (2) Skipped Bolt
--      executions no longer store the event payload or the values their
--      conditions read from it; rows written before that change still hold
--      them, so this removes them from existing skipped rows too.
-- Client impact: additive column plus a one-time data cleanup. Delivery rows
--      written before this migration have no target_url: the worker does not
--      send them (pending or retrying rows are marked failed) and redeliver
--      refuses them. Existing skipped executions keep their event id, source,
--      type, status, error and which conditions passed or failed, but lose
--      the payload copy (trigger_event becomes the _payload_omitted marker)
--      and condition `actual` values. Idempotent: rows already carrying the
--      marker are left alone.

ALTER TABLE agent_webhook_deliveries ADD COLUMN IF NOT EXISTS target_url text;

UPDATE bolt_executions
SET
  trigger_event = CASE
    WHEN jsonb_typeof(trigger_event) = 'object' THEN jsonb_build_object(
      '_event_id', trigger_event -> '_event_id',
      '_source', trigger_event -> '_source',
      '_event_type', trigger_event -> '_event_type',
      '_payload_omitted', true
    )
    ELSE NULL
  END,
  condition_log = CASE
    WHEN jsonb_typeof(condition_log) = 'array' THEN (
      SELECT COALESCE(
        jsonb_agg(
          CASE
            WHEN jsonb_typeof(c.entry) = 'object'
              THEN c.entry || '{"actual": null, "actual_omitted": true}'::jsonb
            ELSE c.entry
          END
          ORDER BY c.ord
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(condition_log) WITH ORDINALITY AS c(entry, ord)
    )
    ELSE condition_log
  END,
  evaluation_trace = CASE
    WHEN jsonb_typeof(evaluation_trace) = 'array' THEN (
      SELECT COALESCE(
        jsonb_agg(
          CASE
            WHEN jsonb_typeof(t.rule) = 'object' AND jsonb_typeof(t.rule -> 'conditions') = 'array'
              THEN jsonb_set(
                t.rule,
                '{conditions}',
                (
                  SELECT COALESCE(
                    jsonb_agg(
                      CASE
                        WHEN jsonb_typeof(k.cond) = 'object'
                          THEN k.cond || '{"actual": null}'::jsonb
                        ELSE k.cond
                      END
                      ORDER BY k.ord
                    ),
                    '[]'::jsonb
                  )
                  FROM jsonb_array_elements(t.rule -> 'conditions') WITH ORDINALITY AS k(cond, ord)
                )
              )
            ELSE t.rule
          END
          ORDER BY t.ord
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(evaluation_trace) WITH ORDINALITY AS t(rule, ord)
    )
    ELSE evaluation_trace
  END
WHERE status = 'skipped'
  AND trigger_event IS NOT NULL
  AND NOT (jsonb_typeof(trigger_event) = 'object' AND trigger_event ? '_payload_omitted');
