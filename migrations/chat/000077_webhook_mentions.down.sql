BEGIN;

ALTER TABLE chat.message_webhook_origins
    DROP COLUMN IF EXISTS mentions_json;

ALTER TABLE chat.conversation_webhooks
    DROP COLUMN IF EXISTS allow_mass_mentions;

COMMIT;
