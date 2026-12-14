-- Signature generation registrar (#1244, P0-D). The group role is provisioned by
-- the DBA (NOLOGIN); this migration only grants it two SECURITY DEFINER functions.
BEGIN;

LOCK TABLE files.scan_receipt_generations IN ACCESS EXCLUSIVE MODE;
-- Defaults keep owner inserts of (generation,engine,daily,database_time) valid.
ALTER TABLE files.scan_receipt_generations
 ADD COLUMN registered_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(registered_at)),
 ADD COLUMN registered_by text NOT NULL DEFAULT session_user,
 ADD COLUMN previous_generation text CHECK (previous_generation ~ '^[a-f0-9]{64}$'),
 ADD COLUMN valid_until timestamptz CHECK (isfinite(valid_until)),
 ADD COLUMN revoked_at timestamptz CHECK (isfinite(revoked_at)),
 ADD COLUMN revoked_by text,
 ADD COLUMN revocation_reason text,
 ADD CONSTRAINT scan_receipt_generation_revocation CHECK (
  (revoked_at IS NULL) = (revoked_by IS NULL)
  AND (revoked_at IS NULL) = (nullif(btrim(revocation_reason),'') IS NULL));

-- A revoked generation stays reserved forever, like a retired receipt key.
-- Identity columns never change; validity of a live generation may be moved
-- by the owner (retirement, or reinstatement after an explicit rollback).
CREATE FUNCTION files.guard_signature_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF TG_OP='TRUNCATE' THEN
  IF EXISTS (SELECT FROM files.scan_receipt_generations WHERE revoked_at IS NOT NULL) THEN
   RAISE EXCEPTION 'revoked signature generations remain reserved' USING ERRCODE='NC008';
  END IF;
  RETURN NULL;
 END IF;
 IF OLD.revoked_at IS NOT NULL AND (TG_OP='DELETE' OR ROW(OLD.*) IS DISTINCT FROM ROW(NEW.*)) THEN
  RAISE EXCEPTION 'revoked signature generations remain reserved' USING ERRCODE='NC008';
 END IF;
 IF TG_OP='DELETE' THEN
  RETURN OLD;
 END IF;
 IF ROW(OLD.generation,OLD.engine,OLD.daily,OLD.database_time,OLD.registered_at,OLD.registered_by,OLD.previous_generation)
    IS DISTINCT FROM
    ROW(NEW.generation,NEW.engine,NEW.daily,NEW.database_time,NEW.registered_at,NEW.registered_by,NEW.previous_generation) THEN
  RAISE EXCEPTION 'registered signature generation identity is immutable' USING ERRCODE='NC008';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scan_receipt_generation_guard BEFORE UPDATE OR DELETE ON files.scan_receipt_generations
 FOR EACH ROW EXECUTE FUNCTION files.guard_signature_generation();
CREATE TRIGGER scan_receipt_generation_truncate_guard BEFORE TRUNCATE ON files.scan_receipt_generations
 FOR EACH STATEMENT EXECUTE FUNCTION files.guard_signature_generation();

-- The registrar login must not also hold an approval, claim or ingest identity.
CREATE FUNCTION files.require_isolated_registrar() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF EXISTS (SELECT FROM pg_catalog.pg_roles r
  WHERE r.rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker','nchat_scan_verifier')
   AND pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')) THEN
  RAISE EXCEPTION 'signature registrar identity is not isolated' USING ERRCODE='NC008';
 END IF;
END $$;

-- Authenticity (sigtool on a private copy) is proven by the registrar; the
-- database enforces format, engine, freshness, skew, monotonicity and revocation.
CREATE FUNCTION files.register_signature_generation(
 p_generation text, p_engine text, p_daily bigint, p_database_time timestamptz
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE existing record; latest record; previous text; max_age integer; t timestamptz;
BEGIN
 PERFORM files.require_isolated_registrar();
 IF p_generation IS NULL OR p_generation !~ '^[a-f0-9]{64}$' OR p_engine IS DISTINCT FROM files.approved_scan_engine()
    OR p_daily IS NULL OR p_daily <= 0 OR p_database_time IS NULL OR NOT isfinite(p_database_time) THEN
  RAISE EXCEPTION 'malformed signature generation' USING ERRCODE='NC008';
 END IF;
 -- Serializes registrars, retirement and revocation; receipt lookups (FOR SHARE) proceed.
 LOCK TABLE files.scan_receipt_generations IN SHARE ROW EXCLUSIVE MODE;
 SELECT g.engine,g.daily,g.database_time,g.revoked_at INTO existing
 FROM files.scan_receipt_generations g WHERE g.generation=p_generation;
 IF FOUND THEN
  IF existing.revoked_at IS NOT NULL THEN
   RAISE EXCEPTION 'revoked signature generation cannot be registered again' USING ERRCODE='NC008';
  END IF;
  IF ROW(existing.engine,existing.daily,existing.database_time) IS DISTINCT FROM ROW(p_engine,p_daily,p_database_time) THEN
   RAISE EXCEPTION 'conflicting signature generation metadata' USING ERRCODE='NC008';
  END IF;
  RETURN 'already_registered';
 END IF;
 SELECT s.max_age_seconds INTO max_age FROM files.signature_policy s WHERE s.id=1 FOR SHARE;
 t := clock_timestamp();
 IF max_age IS NULL OR p_database_time <= t - make_interval(secs=>max_age)
    OR p_database_time > t + interval '5 minutes' THEN
  RAISE EXCEPTION 'signature generation is stale or from the future' USING ERRCODE='NC008';
 END IF;
 SELECT g.generation,g.daily,g.database_time INTO latest FROM files.scan_receipt_generations g
 WHERE g.revoked_at IS NULL ORDER BY g.daily DESC, g.database_time DESC, g.registered_at DESC LIMIT 1;
 IF FOUND THEN
  IF p_daily < latest.daily OR p_database_time < latest.database_time
     OR (p_daily = latest.daily AND p_database_time <> latest.database_time) THEN
   RAISE EXCEPTION 'signature generation would downgrade the registry' USING ERRCODE='NC008';
  END IF;
  previous := latest.generation;
 END IF;
 INSERT INTO files.scan_receipt_generations(generation,engine,daily,database_time,registered_at,registered_by,previous_generation)
 VALUES (p_generation,p_engine,p_daily,p_database_time,t,session_user,previous);
 RETURN 'registered';
END $$;

-- Called once the Guardian acknowledged loading p_loaded: older generations stay
-- valid for a fixed overlap (in-flight receipts expire after 30 s), then expire.
CREATE FUNCTION files.retire_superseded_signature_generations(p_loaded text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE loaded record; t timestamptz; deadline timestamptz; retired integer;
BEGIN
 PERFORM files.require_isolated_registrar();
 LOCK TABLE files.scan_receipt_generations IN SHARE ROW EXCLUSIVE MODE;
 t := clock_timestamp();
 deadline := t + interval '15 minutes';
 SELECT g.daily,g.database_time,g.registered_at INTO loaded FROM files.scan_receipt_generations g
 WHERE g.generation=p_loaded AND g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until>t);
 IF NOT FOUND THEN
  RAISE EXCEPTION 'loaded signature generation is not authorized' USING ERRCODE='NC008';
 END IF;
 UPDATE files.scan_receipt_generations g SET valid_until=deadline
 WHERE g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until>deadline)
  AND ROW(g.daily,g.database_time,g.registered_at) < ROW(loaded.daily,loaded.database_time,loaded.registered_at);
 GET DIAGNOSTICS retired = ROW_COUNT;
 RETURN retired;
END $$;

-- Owner only (no grant): immediate and permanent.
CREATE FUNCTION files.revoke_signature_generation(p_generation text, p_reason text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF nullif(btrim(p_reason),'') IS NULL THEN
  RAISE EXCEPTION 'signature generation revocation requires a reason' USING ERRCODE='NC008';
 END IF;
 LOCK TABLE files.scan_receipt_generations IN SHARE ROW EXCLUSIVE MODE;
 UPDATE files.scan_receipt_generations SET revoked_at=clock_timestamp(), revoked_by=session_user, revocation_reason=p_reason
 WHERE generation=p_generation AND revoked_at IS NULL;
 IF NOT FOUND AND NOT EXISTS (SELECT FROM files.scan_receipt_generations WHERE generation=p_generation) THEN
  RAISE EXCEPTION 'unknown signature generation' USING ERRCODE='NC008';
 END IF;
END $$;

-- Rerun by the owner after the DBA creates the group.
CREATE FUNCTION files.apply_signature_registrar_grants() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,files,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='nchat_signature_registrar') THEN
  RETURN;
 END IF;
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='nchat_signature_registrar'
  AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN
  RAISE EXCEPTION 'nchat_signature_registrar must be a NOLOGIN group without attributes' USING ERRCODE='NC008';
 END IF;
 GRANT USAGE ON SCHEMA files TO nchat_signature_registrar;
 GRANT EXECUTE ON FUNCTION files.register_signature_generation(text,text,bigint,timestamptz),
  files.retire_superseded_signature_generations(text) TO nchat_signature_registrar;
END $$;

-- Same contract as 000023; only revoked or retired generations are refused.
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
  (g.generation,g.engine,g.daily,g.database_time)=(claim.generation,claim.engine,claim.daily,claim.database)
  AND g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until>t) FOR SHARE;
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
       AND database_time>statement_timestamp()-make_interval(secs=>s.max_age_seconds)
       AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>statement_timestamp()))
 );
END $$;

REVOKE ALL ON FUNCTION files.guard_signature_generation(),files.require_isolated_registrar(),
 files.register_signature_generation(text,text,bigint,timestamptz),files.retire_superseded_signature_generations(text),
 files.revoke_signature_generation(text,text),files.apply_signature_registrar_grants() FROM PUBLIC;
SELECT files.apply_signature_registrar_grants();

COMMIT;
