-- Restores the 000023/000024 receipt contract. Revocations cannot be undone by
-- a schema rollback, and retired generations are deleted so they stay refused.
BEGIN;

LOCK TABLE files.scan_receipt_generations IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM files.scan_receipt_generations WHERE revoked_at IS NOT NULL) THEN
  RAISE EXCEPTION 'revoked signature generations cannot be reopened by a schema rollback; repair forward' USING ERRCODE='NC008';
 END IF;
END $$;
DROP TRIGGER scan_receipt_generation_guard ON files.scan_receipt_generations;
DROP TRIGGER scan_receipt_generation_truncate_guard ON files.scan_receipt_generations;
DELETE FROM files.scan_receipt_generations WHERE valid_until IS NOT NULL;

CREATE OR REPLACE FUNCTION files.persist_scan_receipt(
 p_id uuid,p_workspace uuid,p_claim uuid,p_verdict text,p_kid text,p_payload jsonb
) RETURNS TABLE(result_status text,result_preview text,result_outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE active_epoch integer; target files.attachments%ROWTYPE; claim record; t timestamptz;
BEGIN
 SELECT epoch INTO active_epoch FROM files.scan_receipt_policy WHERE id=1 AND enabled FOR SHARE;
 IF active_epoch IS NULL THEN RAISE EXCEPTION 'scan receipt policy inactive' USING ERRCODE='NC007'; END IF;
 target := files.lock_scan_attempt(p_id,p_workspace,p_claim);
 IF target.status<>'pending_scan' THEN RAISE EXCEPTION 'scan attempt superseded' USING ERRCODE='NC005'; END IF;
 -- Structural rejection can withhold delivery but never grant it.
 IF p_verdict='rejected' AND p_payload IS NULL AND p_kid IS NULL THEN
  RETURN QUERY SELECT * FROM files.persist_scan_v2_internal(p_id,p_workspace,p_claim,p_verdict,
   target.format_policy_version,NULL,NULL,NULL,NULL,NULL,NULL);
  RETURN;
 END IF;
 IF files.current_scan_receipt_key(p_kid) IS NULL THEN
  RAISE EXCEPTION 'unknown or inactive receipt verification key' USING ERRCODE='NC007';
 END IF;
 SELECT * INTO claim FROM jsonb_to_record(p_payload) AS c(iss text,attachment uuid,workspace uuid,claim uuid,
  verdict text,digest text,size bigint,epoch integer,format integer,generation text,engine text,daily bigint,
  database timestamptz,loaded timestamptz,completed timestamptz,expires timestamptz);
 t := clock_timestamp();
 IF ROW(claim.attachment,claim.workspace,claim.claim,claim.verdict,claim.size,claim.epoch,claim.format)
      IS DISTINCT FROM ROW(p_id,p_workspace,p_claim,p_verdict,target.size_bytes,active_epoch,target.format_policy_version)
    OR claim.iss IS DISTINCT FROM 'nchat-clamav-guardian'
    OR p_verdict IS NULL OR p_verdict NOT IN ('clean','rejected')
    OR target.scan_content_sha256 IS NULL OR claim.digest IS DISTINCT FROM encode(target.scan_content_sha256,'hex')
    OR claim.completed IS NULL OR claim.completed>t OR claim.expires<=t
    OR claim.expires IS DISTINCT FROM claim.completed+interval '30 seconds'
    OR claim.completed<target.uploaded_at
    OR claim.loaded IS NULL OR claim.database IS NULL OR claim.loaded<claim.database OR claim.completed<claim.loaded
 THEN
  RAISE EXCEPTION 'scan receipt does not match the current object and attempt' USING ERRCODE='NC007';
 END IF;
 PERFORM 1 FROM files.scan_receipt_generations g WHERE
  (g.generation,g.engine,g.daily,g.database_time)=(claim.generation,claim.engine,claim.daily,claim.database) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'unauthorized scan generation' USING ERRCODE='NC007'; END IF;
 PERFORM files.require_active_signature_policy();
 RETURN QUERY SELECT * FROM files.persist_scan_v2_internal(p_id,p_workspace,p_claim,p_verdict,
  claim.format,claim.generation,claim.engine,claim.daily,claim.database,claim.loaded,claim.completed);
EXCEPTION WHEN data_exception THEN
 RAISE EXCEPTION 'invalid scan receipt' USING ERRCODE='NC007';
END $$;

CREATE OR REPLACE FUNCTION files.scan_verifier_ready() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 RETURN EXISTS(
  SELECT FROM files.scan_receipt_policy p, files.signature_policy s, files.scan_queue_policy q
  WHERE p.id=1 AND s.id=1 AND q.id=1 AND p.enabled AND s.enabled AND q.enabled
    AND EXISTS (SELECT FROM files.scan_receipt_keys WHERE NOT revoked AND valid_from<=statement_timestamp() AND valid_until>statement_timestamp())
    AND EXISTS (SELECT FROM files.scan_receipt_generations
     WHERE engine=files.approved_scan_engine() AND database_time<=statement_timestamp()
       AND database_time>statement_timestamp()-make_interval(secs=>s.max_age_seconds))
 );
END $$;

DO $$ BEGIN
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='nchat_signature_registrar') THEN
  REVOKE USAGE ON SCHEMA files FROM nchat_signature_registrar;
 END IF;
END $$;
DROP FUNCTION files.apply_signature_registrar_grants();
DROP FUNCTION files.revoke_signature_generation(text,text);
DROP FUNCTION files.retire_superseded_signature_generations(text);
DROP FUNCTION files.register_signature_generation(text,text,bigint,timestamptz);
DROP FUNCTION files.require_isolated_registrar();
DROP FUNCTION files.guard_signature_generation();
ALTER TABLE files.scan_receipt_generations
 DROP CONSTRAINT scan_receipt_generation_revocation,
 DROP COLUMN revocation_reason,
 DROP COLUMN revoked_by,
 DROP COLUMN revoked_at,
 DROP COLUMN valid_until,
 DROP COLUMN previous_generation,
 DROP COLUMN registered_by,
 DROP COLUMN registered_at;

COMMIT;
