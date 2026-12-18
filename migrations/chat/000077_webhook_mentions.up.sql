-- Issue #1341: server-validated mentions for incoming webhook messages and
-- opt-in mass-mention (@all) permission on incoming webhooks.
-- Blue/Green: additive only. Defaulted columns keep previous releases untouched.
BEGIN;

ALTER TABLE chat.conversation_webhooks
    ADD COLUMN IF NOT EXISTS allow_mass_mentions BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE chat.message_webhook_origins
    ADD COLUMN IF NOT EXISTS mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
