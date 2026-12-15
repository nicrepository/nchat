-- Issue #796: persistent read state for the Notification Center on
-- chat.notification_outbox.
--
-- Distinct from chat.conversation_read_states (conversation read cursor):
-- reading a conversation or opening the Notification Center does not share
-- state with notification.read_at.
--
-- Blue/Green: additive only. Adds a nullable TIMESTAMPTZ column and a partial
-- index over unread live notifications so existing slots keep working untouched.
BEGIN;

ALTER TABLE chat.notification_outbox
    ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_notification_outbox_recipient_unread
    ON chat.notification_outbox (workspace_id, recipient_user_id, occurred_at DESC, id DESC)
    WHERE read_at IS NULL AND status <> 'suppressed';

COMMIT;
