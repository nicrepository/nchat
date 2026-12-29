-- Issue #1395: a scheduled message keeps everything an ordinary one can carry:
-- attachments, the message it answers or quotes, the request for confirmation
-- and the reminders.
--
-- Blue/Green. The dispatcher of the previous release reads send_at and knows
-- none of these columns: it would deliver such a row without them. A row that
-- carries any keeps its real time in deliver_at and a send_at that never comes
-- due, so only a release that knows the columns sends it. The CHECKs hold both
-- halves of that, and refuse an edit by the previous release rather than let it
-- lose the extras. Plain rows are exactly what they were.
--
-- nchat:blue-green contract-phase scheduled_messages_failure_reason_check is replaced by a strictly wider check in the same transaction: every reason the previous release writes still satisfies it, and it reads the two new ones as plain text.
--
-- attachment_ids has no foreign key, like target_id: the send authorizes each
-- one again, and a file that is gone fails the row with a reason.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.scheduled_messages
    ADD COLUMN parent_message_id        UUID,
    ADD COLUMN referenced_message_id    UUID,
    ADD COLUMN attachment_ids           UUID[]  NOT NULL DEFAULT '{}',
    ADD COLUMN acknowledgement_required BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN persistent_notifications BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN deliver_at               TIMESTAMPTZ,
    ADD CONSTRAINT scheduled_messages_deliver_at_check
        CHECK (deliver_at IS NULL OR send_at = TIMESTAMPTZ '9999-01-01 00:00:00+00'),
    ADD CONSTRAINT scheduled_messages_extras_check
        CHECK (deliver_at IS NOT NULL OR (
            parent_message_id IS NULL AND referenced_message_id IS NULL AND attachment_ids = '{}'
            AND NOT acknowledgement_required AND NOT persistent_notifications)),
    DROP CONSTRAINT scheduled_messages_failure_reason_check,
    ADD CONSTRAINT scheduled_messages_failure_reason_check
        CHECK (failure_reason IN ('no_access', 'invalid', 'blocked_link', 'unavailable', 'attachment', 'reference'));

-- The dispatcher's scan by the time a row is really due. The index on send_at
-- stays for the release that still reads it.
CREATE INDEX scheduled_messages_deliver_idx
    ON chat.scheduled_messages ((COALESCE(deliver_at, send_at)))
    WHERE status IN ('scheduled', 'sending');

COMMIT;
