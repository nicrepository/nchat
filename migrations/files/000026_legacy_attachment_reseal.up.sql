-- Legacy attachment reseal (#1244, produção). Attachments approved before the
-- receipt authority (000023) carry no content seal, so with receipts active they
-- can no longer be delivered: the seal is only ever written at upload
-- (pending_upload -> pending_scan). This adds one narrow, audited path that puts
-- such an attachment back through the normal scan pipeline with a seal computed
-- from its authenticated (NCF1) plaintext:
--
--   clean, unsealed  --reseal_legacy_attachment-->  pending_scan, sealed
--
-- From there the scan worker, the Guardian and the receipt verifier decide it
-- exactly as they decide an upload: the verifier still requires a signed receipt
-- whose digest equals this seal, so a wrong seal can only keep the file out of
-- delivery, never let a different content in. Nothing here approves anything.
-- The grant to nchat_file_ingest is meant to be revoked once the backlog is done
-- (files.revoke_legacy_reseal_grants()).
BEGIN;

CREATE TABLE files.legacy_reseals (
 attachment_id uuid PRIMARY KEY,
 workspace_id uuid NOT NULL,
 content_sha256 bytea NOT NULL CHECK (octet_length(content_sha256)=32),
 size_bytes bigint NOT NULL CHECK (size_bytes>0),
 format_policy_version integer NOT NULL CHECK (format_policy_version>0),
 format_id text NOT NULL CHECK (length(format_id) BETWEEN 1 AND 32),
 detected_mime text NOT NULL CHECK (length(detected_mime) BETWEEN 1 AND 255),
 resealed_by text NOT NULL DEFAULT session_user,
 resealed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON files.legacy_reseals FROM PUBLIC;

-- 000023's guard, plus one exception: the reseal function, running as the
-- owner and naming this very row in a transaction-local marker, may seal a
-- clean unsealed row while returning it to pending_scan with receipts active.
CREATE OR REPLACE FUNCTION files.guard_scan_content_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE reseal boolean := false;
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.scan_content_sha256 IS NOT NULL THEN
   RAISE EXCEPTION 'scan seal requires finalization' USING ERRCODE='NC007';
  END IF;
  RETURN NEW;
 END IF;
 IF ROW(OLD.id,OLD.workspace_id,OLD.uploader_id,OLD.destination_kind,OLD.channel_id,OLD.conversation_id,
     OLD.storage_provider,OLD.storage_object_key,OLD.envelope_version,OLD.dek_wrap_version)
    IS DISTINCT FROM
    ROW(NEW.id,NEW.workspace_id,NEW.uploader_id,NEW.destination_kind,NEW.channel_id,NEW.conversation_id,
     NEW.storage_provider,NEW.storage_object_key,NEW.envelope_version,NEW.dek_wrap_version)
    AND (OLD.scan_content_sha256 IS NOT NULL OR files.scan_receipts_enabled() IS DISTINCT FROM false)
 THEN
  RAISE EXCEPTION 'scan storage identity is immutable' USING ERRCODE='NC007';
 END IF;
 IF OLD.scan_content_sha256 IS NOT NULL AND
  ROW(OLD.size_bytes,OLD.ciphertext_size_bytes,OLD.wrapped_dek,OLD.kek_key_id,
      OLD.format_policy_version,OLD.format_id,OLD.declared_mime,OLD.detected_mime,OLD.original_filename,
      OLD.scan_content_sha256)
  IS DISTINCT FROM
  ROW(NEW.size_bytes,NEW.ciphertext_size_bytes,NEW.wrapped_dek,NEW.kek_key_id,
      NEW.format_policy_version,NEW.format_id,NEW.declared_mime,NEW.detected_mime,NEW.original_filename,
      NEW.scan_content_sha256)
 THEN
  RAISE EXCEPTION 'scan seal is immutable' USING ERRCODE='NC007';
 END IF;
 -- Nested so the marker and owner lookups only run for this one transition.
 IF OLD.scan_content_sha256 IS NULL AND NEW.scan_content_sha256 IS NOT NULL
    AND OLD.status='clean' AND NEW.status='pending_scan' THEN
  IF files.scan_receipts_enabled() IS TRUE
     AND current_setting('nchat.legacy_reseal', true) IS NOT DISTINCT FROM OLD.id::text
     AND current_user::regrole IS NOT DISTINCT FROM (SELECT p.proowner::regrole FROM pg_catalog.pg_proc p
       WHERE p.oid=to_regprocedure('files.reseal_legacy_attachment(uuid,uuid,bytea,bigint,integer,text,text)'))
  THEN
   reseal := true;
  END IF;
 END IF;
 IF OLD.scan_content_sha256 IS NULL AND NEW.scan_content_sha256 IS NOT NULL AND NOT reseal
    AND (OLD.status <> 'pending_upload' OR NEW.status <> 'pending_scan' OR files.scan_receipts_enabled() IS DISTINCT FROM true) THEN
  RAISE EXCEPTION 'scan seal requires finalization' USING ERRCODE='NC007';
 END IF;
 IF OLD.status='pending_upload' AND NEW.status='pending_scan' AND NEW.scan_content_sha256 IS NULL
    AND files.scan_receipts_enabled() IS DISTINCT FROM false THEN
  RAISE EXCEPTION 'scan seal required' USING ERRCODE='NC007';
 END IF;
 RETURN NEW;
END $$;

-- Returns missing | sealed | skipped | resealed, so a rerun is idempotent.
CREATE FUNCTION files.reseal_legacy_attachment(
 p_id uuid,p_workspace uuid,p_digest bytea,p_size bigint,p_format_version integer,p_format_id text,p_detected_mime text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE target files.attachments%ROWTYPE;
BEGIN
 IF files.scan_receipts_enabled() IS NOT TRUE THEN
  RAISE EXCEPTION 'legacy reseal requires active scan receipts' USING ERRCODE='NC007';
 END IF;
 PERFORM files.require_scan_fencing();
 IF p_id IS NULL OR p_workspace IS NULL OR p_digest IS NULL OR octet_length(p_digest)<>32
    OR p_size IS NULL OR p_size<=0 OR p_format_version IS NULL OR p_format_version<=0
    OR p_format_id IS NULL OR length(p_format_id) NOT BETWEEN 1 AND 32
    OR p_detected_mime IS NULL OR length(p_detected_mime) NOT BETWEEN 1 AND 255 THEN
  RAISE EXCEPTION 'invalid legacy reseal' USING ERRCODE='22023';
 END IF;
 SELECT * INTO target FROM files.attachments WHERE id=p_id AND workspace_id=p_workspace FOR UPDATE;
 IF NOT FOUND OR target.deleted_at IS NOT NULL THEN
  RETURN 'missing';
 END IF;
 IF target.scan_content_sha256 IS NOT NULL THEN
  RETURN 'sealed';
 END IF;
 IF target.status<>'clean' THEN
  RETURN 'skipped';
 END IF;
 IF target.size_bytes IS DISTINCT FROM p_size THEN
  RAISE EXCEPTION 'legacy reseal size mismatch' USING ERRCODE='NC007';
 END IF;
 PERFORM set_config('nchat.legacy_reseal', p_id::text, true);
 UPDATE files.attachments
    SET status='pending_scan', scan_content_sha256=p_digest,
        format_policy_version=p_format_version, format_id=p_format_id, detected_mime=p_detected_mime,
        scan_attempts=0, scan_next_attempt_at=now(), scan_lease_until=NULL, scan_claim_token=NULL,
        scan_last_error=NULL, scan_failed_at=NULL, updated_at=now()
  WHERE id=p_id;
 PERFORM set_config('nchat.legacy_reseal', '', true);
 INSERT INTO files.legacy_reseals(attachment_id,workspace_id,content_sha256,size_bytes,format_policy_version,format_id,detected_mime)
 VALUES (p_id,p_workspace,p_digest,p_size,p_format_version,p_format_id,p_detected_mime);
 RETURN 'resealed';
END $$;

-- Rerun by the owner after the DBA creates the ingest group.
CREATE FUNCTION files.apply_legacy_reseal_grants() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='nchat_file_ingest') THEN
  GRANT EXECUTE ON FUNCTION files.reseal_legacy_attachment(uuid,uuid,bytea,bigint,integer,text,text) TO nchat_file_ingest;
  GRANT SELECT ON files.legacy_reseals TO nchat_file_ingest;
 END IF;
END $$;

-- Run by the owner when the backlog is done; the function stays for audit.
CREATE FUNCTION files.revoke_legacy_reseal_grants() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='nchat_file_ingest') THEN
  REVOKE ALL ON FUNCTION files.reseal_legacy_attachment(uuid,uuid,bytea,bigint,integer,text,text) FROM nchat_file_ingest;
  REVOKE ALL ON files.legacy_reseals FROM nchat_file_ingest;
 END IF;
END $$;

REVOKE ALL ON FUNCTION files.reseal_legacy_attachment(uuid,uuid,bytea,bigint,integer,text,text),
 files.apply_legacy_reseal_grants(),files.revoke_legacy_reseal_grants() FROM PUBLIC;
SELECT files.apply_legacy_reseal_grants();

COMMIT;
