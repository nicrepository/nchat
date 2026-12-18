BEGIN;

DROP INDEX IF EXISTS chat.messages_dm_sequence_uidx;
DROP INDEX IF EXISTS chat.messages_channel_sequence_uidx;

COMMIT;
