-- Restores the 000023 seal guard. Reseals already recorded cannot be undone by a
-- schema rollback: their rows are back in the normal pipeline and the audit stays.
BEGIN;

DO $$ BEGIN
 IF EXISTS (SELECT FROM files.legacy_reseals) THEN
  RAISE EXCEPTION 'legacy reseals are recorded; repair forward instead of rolling back' USING ERRCODE='NC008';
 END IF;
END $$;

CREATE OR REPLACE FUNCTION files.guard_scan_content_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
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
 IF OLD.scan_content_sha256 IS NULL AND NEW.scan_content_sha256 IS NOT NULL
    AND (OLD.status <> 'pending_upload' OR NEW.status <> 'pending_scan' OR files.scan_receipts_enabled() IS DISTINCT FROM true) THEN
  RAISE EXCEPTION 'scan seal requires finalization' USING ERRCODE='NC007';
 END IF;
 IF OLD.status='pending_upload' AND NEW.status='pending_scan' AND NEW.scan_content_sha256 IS NULL
    AND files.scan_receipts_enabled() IS DISTINCT FROM false THEN
  RAISE EXCEPTION 'scan seal required' USING ERRCODE='NC007';
 END IF;
 RETURN NEW;
END $$;

DROP FUNCTION files.revoke_legacy_reseal_grants();
DROP FUNCTION files.apply_legacy_reseal_grants();
DROP FUNCTION files.reseal_legacy_attachment(uuid,uuid,bytea,bigint,integer,text,text);
DROP TABLE files.legacy_reseals;

COMMIT;
