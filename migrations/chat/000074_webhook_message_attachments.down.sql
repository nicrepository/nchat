BEGIN;

ALTER TABLE chat.message_webhook_origins
    DROP COLUMN IF EXISTS attachments_json;

COMMIT;
