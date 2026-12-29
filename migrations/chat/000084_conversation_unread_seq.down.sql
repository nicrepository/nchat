-- Issue #1221: drop the unread frontier. Not an operational rollback: it discards
-- read state, so it refuses to run, whoever runs it, once the capability
-- CHAT_MESSAGE_SEQ_UNREAD_ENABLED was ever opened, while a chat-service that
-- names unread_seq (#1221+) is connected, and while the column holds values. A
-- slot scaled to zero is not connected, but what it wrote is still there.
-- Discarding those values is a separate, approved step (runbook, message
-- sequence section).
--
-- migrate.sh runs the lines between the markers by themselves first, so that a
-- refusal does not leave the migration marked dirty.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE chat.conversation_read_state IN ACCESS EXCLUSIVE MODE;

-- @guard
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_attribute
               WHERE attrelid = 'chat.conversation_read_state'::regclass AND attname = 'unread_seq'
                 AND col_description(attrelid, attnum) LIKE 'unread by message_seq: %') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'unread by message_seq was opened on this database; 000084 does not go down';
    ELSIF EXISTS (SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND application_name LIKE 'chat-service unread=%') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'a chat-service that uses unread_seq is connected; 000084 does not go down';
    ELSIF EXISTS (SELECT 1 FROM chat.conversation_read_state WHERE unread_seq IS NOT NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'unread_seq holds read state; 000084 does not go down';
    END IF;
END;
$$;
-- @end-guard

ALTER TABLE chat.conversation_read_state DROP COLUMN IF EXISTS unread_seq;

COMMIT;
