-- Destroys every assigned sequence. Allowed only while nothing reads message_seq
-- (until #1217); after that it is a contract operation needing its own review.
BEGIN;

DROP TRIGGER IF EXISTS message_sequence_assign ON chat.messages;
DROP TRIGGER IF EXISTS message_sequence_validate ON chat.messages;
DROP TRIGGER message_sequence_00_guard ON chat.messages;
ALTER TABLE chat.messages DROP CONSTRAINT IF EXISTS messages_no_legacy_pending;
ALTER TABLE chat.messages DROP COLUMN message_seq;
ALTER TABLE chat.messages DROP COLUMN message_seq_history;
DROP FUNCTION message_sequence_private.recover(text, text, text);
DROP FUNCTION message_sequence_private.backup_proof();
DROP FUNCTION message_sequence_private.integrity_digest();
DROP FUNCTION message_sequence_private.activate(text, text, text);
DROP FUNCTION message_sequence_private.verify_runtime();
DROP FUNCTION message_sequence_private.verify_readiness();
DROP FUNCTION message_sequence_private.verify_privileges(regrole);
DROP FUNCTION message_sequence_private.verify_data();
DROP FUNCTION message_sequence_private.verify_ownership(regrole, regrole);
DROP FUNCTION message_sequence_private.restrict_runtime();
DROP FUNCTION message_sequence_private.backfill_batch(uuid, uuid, uuid, integer);
DROP FUNCTION message_sequence_private.activation_state();
DROP FUNCTION message_sequence_private.controls(boolean);
DROP FUNCTION message_sequence_private.indexes_ready();
DROP FUNCTION message_sequence_private.assign();
DROP FUNCTION message_sequence_private.validate_publication();
DROP FUNCTION message_sequence_private.guard();
DROP FUNCTION message_sequence_private.lock_target(uuid, uuid, uuid);
DROP TABLE message_sequence_private.activation;
DROP TABLE message_sequence_private.recovery_audit;
DROP TABLE message_sequence_private.installation;
DROP TABLE message_sequence_private.counters;
DROP SCHEMA message_sequence_private;

DO $$
DECLARE writable text;
BEGIN
    IF to_regrole('nchat_app') IS NOT NULL THEN
        SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) INTO writable
        FROM pg_attribute WHERE attrelid = 'chat.messages'::regclass
          AND attnum > 0 AND NOT attisdropped;
        EXECUTE format('REVOKE INSERT (%s), UPDATE (%s) ON chat.messages FROM nchat_app', writable, writable);
        GRANT INSERT, UPDATE ON chat.messages TO nchat_app;
    END IF;
END;
$$;

COMMIT;
