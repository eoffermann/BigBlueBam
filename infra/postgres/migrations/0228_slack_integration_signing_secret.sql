-- 0228_slack_integration_signing_secret.sql
-- Why: Slack slash-command requests can be verified with the Slack app
--      signing secret (HMAC over the request body, X-Slack-Signature header).
--      Each project integration may store its own signing secret; when set,
--      the /webhooks/slack/command handler requires a valid signature.
-- Client impact: additive only (one nullable column).

ALTER TABLE slack_integrations ADD COLUMN IF NOT EXISTS signing_secret text;
