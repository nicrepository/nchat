-- Issue #1395: a message whose extras are about to be dropped is not sent
-- without them. It stays with its author as failed, text and time included.
-- Allowed only while no slot runs a release that schedules extras.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.scheduled_messages
    DROP CONSTRAINT scheduled_messages_extras_check,
    DROP CONSTRAINT scheduled_messages_deliver_at_check;

UPDATE chat.scheduled_messages
SET status = 'failed', failure_reason = 'invalid', send_at = COALESCE(deliver_at, send_at),
    lease_until = NULL, claim_id = NULL
WHERE deliver_at IS NOT NULL OR failure_reason IN ('attachment', 'reference');

DROP INDEX chat.scheduled_messages_deliver_idx;

ALTER TABLE chat.scheduled_messages
    DROP COLUMN parent_message_id,
    DROP COLUMN referenced_message_id,
    DROP COLUMN attachment_ids,
    DROP COLUMN acknowledgement_required,
    DROP COLUMN persistent_notifications,
    DROP COLUMN deliver_at,
    DROP CONSTRAINT scheduled_messages_failure_reason_check,
    ADD CONSTRAINT scheduled_messages_failure_reason_check
        CHECK (failure_reason IN ('no_access', 'invalid', 'blocked_link', 'unavailable'));

COMMIT;
