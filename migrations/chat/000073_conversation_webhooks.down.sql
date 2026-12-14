BEGIN;

DROP TABLE IF EXISTS chat.webhook_audit_logs;
DROP TABLE IF EXISTS chat.webhook_outbox_events;
DROP TABLE IF EXISTS chat.webhook_incoming_deliveries;
DROP TABLE IF EXISTS chat.message_webhook_origins;
DROP TABLE IF EXISTS chat.conversation_webhooks;

COMMIT;
