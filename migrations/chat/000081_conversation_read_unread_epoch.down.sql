-- Issue #1316: remove unread_epoch and its non-negative check constraint.
-- Rollback order: move every slot to a release older than #1316 first.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.conversation_read_state
    DROP CONSTRAINT IF EXISTS conversation_read_state_unread_epoch_nonneg,
    DROP COLUMN IF EXISTS unread_epoch;

COMMIT;
