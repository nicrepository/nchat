BEGIN;

DROP INDEX IF EXISTS chat.idx_notification_outbox_recipient_unread;

ALTER TABLE chat.notification_outbox
    DROP COLUMN IF EXISTS read_at;

COMMIT;
