-- nchat:blue-green contract-phase The rename and compatible replacement of v2 are atomic. Legacy access is revoked by the separate activation only after draining old workers.
BEGIN;

CREATE TABLE files.scan_receipt_policy (
 id smallint PRIMARY KEY CHECK (id=1),
 enabled boolean NOT NULL DEFAULT false,
 epoch integer NOT NULL DEFAULT 1 CHECK (epoch>0),
 approval_reference text,
 CHECK (NOT enabled OR nullif(btrim(approval_reference),'') IS NOT NULL)
);
INSERT INTO files.scan_receipt_policy(id) VALUES (1);
CREATE TABLE files.scan_receipt_keys (
 kid text PRIMARY KEY CHECK (kid ~ '^[a-zA-Z0-9_-]{1,64}$'),
 public_key bytea UNIQUE NOT NULL CHECK (octet_length(public_key)=32),
 valid_from timestamptz NOT NULL,
 valid_until timestamptz NOT NULL,
 revoked boolean NOT NULL DEFAULT false,
 CHECK (isfinite(valid_from) AND isfinite(valid_until) AND valid_until>valid_from)
);
-- A retired identifier remains reserved and can never be reopened.
CREATE FUNCTION files.guard_receipt_key_rotation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  RAISE EXCEPTION 'retired receipt key IDs must remain reserved' USING ERRCODE='NC007';
 END IF;
 IF (OLD.kid,OLD.public_key,OLD.valid_from) IS DISTINCT FROM (NEW.kid,NEW.public_key,NEW.valid_from)
    OR NEW.valid_until>OLD.valid_until OR (OLD.revoked AND NOT NEW.revoked) THEN
  RAISE EXCEPTION 'receipt key trust cannot be reopened' USING ERRCODE='NC007';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scan_receipt_key_rotation BEFORE UPDATE OR DELETE ON files.scan_receipt_keys
 FOR EACH ROW EXECUTE FUNCTION files.guard_receipt_key_rotation();

CREATE TABLE files.scan_receipt_generations (
 generation text PRIMARY KEY CHECK (generation ~ '^[a-f0-9]{64}$'),
 engine text NOT NULL,
 daily bigint NOT NULL CHECK (daily>0),
 database_time timestamptz NOT NULL CHECK (isfinite(database_time))
);
ALTER TABLE files.attachments ADD COLUMN scan_content_sha256 bytea
 CHECK (scan_content_sha256 IS NULL OR octet_length(scan_content_sha256)=32);

CREATE FUNCTION files.guard_scan_receipt_epoch() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF OLD.enabled AND (NOT NEW.enabled OR NEW.epoch<OLD.epoch) THEN
  RAISE EXCEPTION 'scan receipt authority cannot be downgraded' USING ERRCODE='NC007';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scan_receipt_epoch_guard BEFORE UPDATE ON files.scan_receipt_policy
 FOR EACH ROW EXECUTE FUNCTION files.guard_scan_receipt_epoch();

CREATE FUNCTION files.scan_receipts_enabled() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
 SELECT enabled FROM files.scan_receipt_policy WHERE id=1 FOR SHARE
$$;

-- The digest identifies the exact plaintext accepted by the trusted upload
-- path. Only the finalizing UPDATE may set it and the storage binding is frozen.
CREATE FUNCTION files.guard_scan_content_seal() RETURNS trigger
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
CREATE TRIGGER attachments_scan_content_seal
 BEFORE INSERT OR UPDATE ON files.attachments FOR EACH ROW EXECUTE FUNCTION files.guard_scan_content_seal();

ALTER FUNCTION files.persist_scan_v2(uuid,uuid,uuid,text,integer,text,text,bigint,timestamptz,timestamptz,timestamptz)
 RENAME TO persist_scan_v2_internal;

CREATE FUNCTION files.persist_scan_v2(
 uuid,uuid,uuid,text,integer,text,text,bigint,timestamptz,timestamptz,timestamptz
) RETURNS TABLE (result_status text,result_preview text,result_outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF files.scan_receipts_enabled() IS DISTINCT FROM false THEN
  RAISE EXCEPTION 'authenticated scan receipt required' USING ERRCODE='NC007';
 END IF;
 RETURN QUERY SELECT * FROM files.persist_scan_v2_internal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11);
END $$;

-- Keep the authorized public key locked in the verifier's transaction.
CREATE FUNCTION files.current_scan_receipt_key(p_kid text) RETURNS bytea
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
 SELECT k.public_key FROM files.scan_receipt_keys k
 WHERE k.kid=p_kid AND NOT k.revoked AND clock_timestamp()>=k.valid_from AND clock_timestamp()<k.valid_until FOR SHARE
$$;

-- Expose readiness as a boolean without granting access to the policy tables.
CREATE FUNCTION files.scan_verifier_ready() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
 SELECT EXISTS(
  SELECT FROM files.scan_receipt_policy p, files.signature_policy s, files.scan_queue_policy q
  WHERE p.id=1 AND s.id=1 AND q.id=1 AND p.enabled AND s.enabled AND q.enabled
    AND EXISTS (SELECT FROM files.scan_receipt_keys WHERE NOT revoked AND valid_from<=statement_timestamp() AND valid_until>statement_timestamp())
    AND EXISTS (SELECT FROM files.scan_receipt_generations
     WHERE database_time<=statement_timestamp()
       AND database_time>statement_timestamp()-make_interval(secs=>s.max_age_seconds))
 )
$$;

CREATE FUNCTION files.persist_scan_receipt(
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

CREATE FUNCTION files.apply_scan_receipt_grants() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_app') THEN
  REVOKE ALL ON files.scan_receipt_keys,files.scan_receipt_generations,files.scan_receipt_policy FROM nchat_app;
  REVOKE INSERT(scan_content_sha256),UPDATE(scan_content_sha256) ON files.attachments FROM nchat_app;
  REVOKE ALL ON FUNCTION files.persist_scan_v2_internal FROM nchat_app;
  GRANT EXECUTE ON FUNCTION files.scan_receipts_enabled() TO nchat_app;
  IF files.scan_receipts_enabled() IS DISTINCT FROM false THEN
   REVOKE ALL ON FUNCTION files.persist_scan_v2,files.persist_proven_scan,files.claim_scans,files.retry_scan FROM nchat_app;
  ELSE
   GRANT EXECUTE ON FUNCTION files.persist_scan_v2 TO nchat_app;
  END IF;
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_file_ingest') THEN
  GRANT UPDATE(scan_content_sha256) ON files.attachments TO nchat_file_ingest;
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_scan_worker') THEN
  GRANT USAGE ON SCHEMA files TO nchat_scan_worker;
  GRANT SELECT(status,deleted_at,wrapped_dek,kek_key_id,scan_next_attempt_at,scan_lease_until)
   ON files.attachments TO nchat_scan_worker;
  GRANT EXECUTE ON FUNCTION files.claim_scans,files.retry_scan TO nchat_scan_worker;
  REVOKE ALL ON FUNCTION files.current_scan_receipt_key(text),files.persist_scan_receipt FROM nchat_scan_worker;
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='nchat_scan_verifier') THEN
  GRANT USAGE ON SCHEMA files TO nchat_scan_verifier;
  GRANT EXECUTE ON FUNCTION files.current_scan_receipt_key(text),files.persist_scan_receipt,files.scan_verifier_ready() TO nchat_scan_verifier;
 END IF;
END $$;

CREATE FUNCTION files.enable_scan_receipts(p_approval text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 PERFORM 1 FROM files.scan_receipt_policy WHERE id=1 AND NOT enabled FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'scan receipt activation unavailable' USING ERRCODE='NC007'; END IF;
 PERFORM files.require_active_signature_policy();
 PERFORM files.require_scan_fencing();
 UPDATE files.scan_receipt_policy SET enabled=true,approval_reference=p_approval WHERE id=1;
 -- The uncommitted transition is visible to readiness and rolls back on failure.
 IF NOT files.scan_verifier_ready()
    OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker','nchat_scan_verifier')) <> 4
 THEN
  RAISE EXCEPTION 'scan receipt prerequisites unavailable' USING ERRCODE='NC007';
 END IF;
 PERFORM files.apply_scan_receipt_grants();
 IF EXISTS (
  SELECT FROM pg_roles AS untrusted CROSS JOIN pg_proc AS approval
  WHERE untrusted.rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker') AND approval.pronamespace='files'::regnamespace
   AND approval.proname IN ('persist_scan_receipt','persist_scan_v2','persist_scan_v2_internal','persist_proven_scan','persist_proven_scan_internal')
   AND has_function_privilege(untrusted.oid,approval.oid,'EXECUTE')
 ) OR EXISTS (
  SELECT FROM pg_roles a CROSS JOIN pg_roles b
  WHERE a.rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker','nchat_scan_verifier')
   AND b.rolname='nchat_scan_verifier' AND a.oid<>b.oid
   AND (pg_has_role(a.oid,b.oid,'MEMBER') OR pg_has_role(b.oid,a.oid,'MEMBER'))
 ) OR pg_has_role('nchat_app','nchat_file_ingest','MEMBER')
   OR pg_has_role('nchat_app','nchat_scan_worker','MEMBER')
   OR pg_has_role('nchat_file_ingest','nchat_scan_worker','MEMBER')
   OR pg_has_role('nchat_scan_worker','nchat_app','MEMBER')
   OR pg_has_role('nchat_scan_worker','nchat_file_ingest','MEMBER') THEN
  RAISE EXCEPTION 'scan receipt roles are not isolated' USING ERRCODE='NC007';
 END IF;
END $$;

REVOKE ALL ON files.scan_receipt_policy,files.scan_receipt_keys,files.scan_receipt_generations FROM PUBLIC;
REVOKE ALL ON FUNCTION files.scan_receipts_enabled(),files.guard_scan_content_seal(),files.persist_scan_v2_internal,
 files.persist_scan_v2,files.current_scan_receipt_key(text),files.persist_scan_receipt,files.scan_verifier_ready(),
 files.apply_scan_receipt_grants(),files.enable_scan_receipts(text),files.guard_scan_receipt_epoch(),files.guard_receipt_key_rotation() FROM PUBLIC;
SELECT files.apply_scan_receipt_grants();
COMMIT;
