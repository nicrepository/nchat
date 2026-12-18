-- Unique message sequence per conversation (#1216). Separate from 000078 so the
-- build holds SHARE (writes wait, reads continue) instead of ACCESS EXCLUSIVE.
-- lock_timeout bounds the wait for the lock; statement_timeout bounds the build,
-- which scans the whole table even though the partial index starts empty. A table
-- too large for the budget is indexed CONCURRENTLY before the deploy (runbook):
-- IF NOT EXISTS then skips the build, and activation refuses an INVALID index.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE UNIQUE INDEX IF NOT EXISTS messages_channel_sequence_uidx ON chat.messages (workspace_id, channel_id, message_seq)
    WHERE channel_id IS NOT NULL AND message_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS messages_dm_sequence_uidx ON chat.messages (workspace_id, dm_conversation_id, message_seq)
    WHERE dm_conversation_id IS NOT NULL AND message_seq IS NOT NULL;

COMMIT;
