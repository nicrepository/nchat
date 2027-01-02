\set ON_ERROR_STOP on

BEGIN;

REVOKE ALL ON SCHEMA auth, chat, files FROM nchat_app;
GRANT USAGE ON SCHEMA auth, chat, files TO nchat_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth, chat, files TO nchat_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA auth, chat, files TO nchat_app;

ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA auth
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nchat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA chat
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nchat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA files
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nchat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA auth
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO nchat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA chat
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO nchat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE nchat_migrator IN SCHEMA files
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO nchat_app;

-- The signature gate is operator-owned, even after broad runtime grants above.
-- Compatible with databases that have not expanded to files/000020 yet.
DO $$ BEGIN
 IF to_regclass('files.signature_policy') IS NOT NULL THEN
  REVOKE ALL ON files.signature_policy FROM nchat_app;
  GRANT SELECT ON files.signature_policy TO nchat_app;
  GRANT EXECUTE ON FUNCTION files.require_active_signature_policy() TO nchat_app;
 END IF;
END $$;


-- Table-level grants override column restrictions, so revoke those first.
DO $$
DECLARE writable text;
BEGIN
 IF to_regclass('files.signature_policy') IS NOT NULL THEN
  SELECT string_agg(format('%I',attname),',' ORDER BY attnum) INTO writable
  FROM pg_attribute WHERE attrelid='files.attachments'::regclass AND attnum>0 AND NOT attisdropped
   AND attname NOT IN ('scan_signature_generation','scan_engine_version','scan_signature_version',
                      'scan_database_time','scan_loaded_at','scan_completed_at','scan_content_sha256');
  REVOKE INSERT,UPDATE ON files.attachments FROM nchat_app;
  EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON files.attachments TO nchat_app',writable,writable);
  GRANT EXECUTE ON FUNCTION files.persist_proven_scan TO nchat_app;
 END IF;
END $$;

DO $$ BEGIN
 IF to_regclass('files.scan_queue_policy') IS NOT NULL THEN
  REVOKE ALL ON files.scan_queue_policy FROM nchat_app;
  GRANT SELECT ON files.scan_queue_policy TO nchat_app;
  REVOKE ALL ON FUNCTION files.persist_proven_scan_internal FROM nchat_app;
  GRANT EXECUTE ON FUNCTION files.scan_fencing_enabled(),files.claim_scans(integer,double precision),files.persist_scan_v2,files.retry_scan TO nchat_app;
 END IF;
END $$;

-- Capacity is migration-owner controlled; regrants must not reopen admission.
DO $$ BEGIN
 IF to_regclass('files.scan_capacity_policy') IS NOT NULL THEN
  REVOKE ALL ON files.scan_capacity_policy,files.scan_capacity_reservations FROM nchat_app;
  GRANT SELECT ON files.scan_capacity_policy,files.scan_capacity_reservations TO nchat_app;
  REVOKE ALL ON FUNCTION files.release_terminal_scan_capacity() FROM nchat_app;
 END IF;
END $$;


-- Restore exclusions inside the same transaction as the broad runtime grants.
DO $$ BEGIN
 IF to_regclass('files.scan_receipt_policy') IS NOT NULL THEN
  PERFORM files.apply_scan_receipt_grants();
 END IF;
END $$;
-- Access marks (chat/000087) are written by triggers alone.
DO $$ BEGIN
 IF to_regclass('chat.access_marks') IS NOT NULL THEN
  REVOKE ALL ON chat.access_marks FROM nchat_app;
  GRANT SELECT ON chat.access_marks TO nchat_app;
 END IF;
END $$;
-- The collection gate and who was informed (chat/000089): the owner's scripts alone.
DO $$ BEGIN
 IF to_regclass('chat.exposure_gate') IS NOT NULL THEN
  REVOKE ALL ON chat.exposure_gate, chat.read_receipt_informed FROM nchat_app;
  GRANT SELECT ON chat.exposure_gate, chat.read_receipt_informed TO nchat_app;
 END IF;
END $$;
DO $$ BEGIN
 IF to_regnamespace('message_sequence_private') IS NOT NULL THEN
  PERFORM message_sequence_private.restrict_runtime();
  PERFORM message_sequence_private.verify_runtime();
 ELSIF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('chat.messages')
               AND attname = 'message_seq' AND NOT attisdropped) THEN
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence private schema is missing';
 END IF;
END $$;
COMMIT;
