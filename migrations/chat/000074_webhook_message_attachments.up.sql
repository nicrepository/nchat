-- Issue #1322: structured rich card attachments for incoming webhook messages.
-- Blue/Green: additive only. Adds a defaulted JSONB column on
-- chat.message_webhook_origins so older releases continue working untouched.
BEGIN;

ALTER TABLE chat.message_webhook_origins
    ADD COLUMN IF NOT EXISTS attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
