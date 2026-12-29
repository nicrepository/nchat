-- Issue #1393: index only, so the rollback loses no data and can run with any
-- release serving; the count keeps working, only slower.
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS chat.idx_notification_outbox_recipient_mention;

COMMIT;
