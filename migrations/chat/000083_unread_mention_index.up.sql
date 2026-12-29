-- Issue #1393: the unread mentions of one reader, counted per conversation.
--
-- Partial over kind = 'mention', which is a small share of the outbox: direct
-- messages are most of it and grow with every message sent. Without it the
-- sidebar would read all of a reader's notifications to find the mentions.
--
-- Blue/Green: additive only; no release refers to the index by name.
--
-- CREATE INDEX holds SHARE (writes to the outbox wait, reads continue) for the
-- build. lock_timeout bounds the wait for the lock and statement_timeout the
-- build. A table too large for the budget is indexed CONCURRENTLY before the
-- deploy, as 000079 describes: IF NOT EXISTS then skips the build.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS idx_notification_outbox_recipient_mention
    ON chat.notification_outbox (recipient_user_id, workspace_id, message_id)
    WHERE kind = 'mention';

COMMIT;
