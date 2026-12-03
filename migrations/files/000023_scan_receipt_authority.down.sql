BEGIN;
LOCK TABLE files.scan_receipt_policy IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM files.scan_receipt_policy WHERE id=1 AND NOT enabled) THEN
  RAISE EXCEPTION 'activated scan receipt authority cannot be removed' USING ERRCODE='NC007';
 END IF;
END $$;
DROP TRIGGER scan_receipt_epoch_guard ON files.scan_receipt_policy;
DROP FUNCTION files.guard_scan_receipt_epoch();
DROP TRIGGER attachments_scan_content_seal ON files.attachments;
DROP FUNCTION files.guard_scan_content_seal();
DROP FUNCTION files.enable_scan_receipts(text);
DROP FUNCTION files.apply_scan_receipt_grants();
DROP FUNCTION files.persist_scan_receipt;
DROP FUNCTION files.current_scan_receipt_key(text);
DROP FUNCTION files.scan_verifier_ready();
DROP FUNCTION files.persist_scan_v2;
ALTER FUNCTION files.persist_scan_v2_internal(uuid,uuid,uuid,text,integer,text,text,bigint,timestamptz,timestamptz,timestamptz)
 RENAME TO persist_scan_v2;
DO $$ BEGIN
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_app') THEN
  GRANT EXECUTE ON FUNCTION files.persist_scan_v2 TO nchat_app;
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_scan_worker') THEN
  REVOKE USAGE ON SCHEMA files FROM nchat_scan_worker;
  REVOKE EXECUTE ON FUNCTION files.claim_scans,files.retry_scan FROM nchat_scan_worker;
  REVOKE SELECT(status,deleted_at,wrapped_dek,kek_key_id,scan_next_attempt_at,scan_lease_until)
   ON files.attachments FROM nchat_scan_worker;
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_scan_verifier') THEN
  REVOKE USAGE ON SCHEMA files FROM nchat_scan_verifier;
 END IF;
END $$;
DROP FUNCTION files.scan_receipts_enabled();
ALTER TABLE files.attachments DROP COLUMN scan_content_sha256;
DROP TRIGGER scan_receipt_key_rotation ON files.scan_receipt_keys;
DROP FUNCTION files.guard_receipt_key_rotation();
DROP TABLE files.scan_receipt_generations,files.scan_receipt_keys,files.scan_receipt_policy;
COMMIT;
