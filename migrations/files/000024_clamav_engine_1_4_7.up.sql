BEGIN;

-- Drain approvals before replacing the exact approved engine.
LOCK TABLE files.signature_policy IN ACCESS EXCLUSIVE MODE;
CREATE FUNCTION files.approved_scan_engine() RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$ SELECT '1.4.7'::text $$;
REVOKE ALL ON FUNCTION files.approved_scan_engine() FROM PUBLIC;

CREATE OR REPLACE FUNCTION files.require_fresh_scan() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, files, pg_temp AS $$
DECLARE policy files.signature_policy%ROWTYPE;
DECLARE checked_at timestamptz;
DECLARE proof_changed boolean := true;
BEGIN
 IF TG_OP = 'UPDATE' THEN
  proof_changed := ROW(NEW.scan_signature_generation, NEW.scan_engine_version,
   NEW.scan_signature_version, NEW.scan_database_time, NEW.scan_loaded_at, NEW.scan_completed_at)
   IS DISTINCT FROM ROW(OLD.scan_signature_generation, OLD.scan_engine_version,
   OLD.scan_signature_version, OLD.scan_database_time, OLD.scan_loaded_at, OLD.scan_completed_at);
  IF TG_WHEN = 'AFTER' AND OLD.status = 'clean' AND NOT proof_changed THEN RETURN NEW; END IF;
 END IF;
 IF NEW.status <> 'clean' THEN
  IF TG_OP = 'UPDATE' AND proof_changed THEN
   RAISE EXCEPTION 'evidence requires a completed clean scan' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
 END IF;
 -- Serializes policy changes with the approval transaction, including N/N+1.
 SELECT * INTO policy FROM files.signature_policy WHERE id = 1 FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'signature policy missing' USING ERRCODE = 'NC002'; END IF;
 IF NOT policy.enabled THEN
  -- A partial rollback must not make existing forensic evidence mutable.
  IF TG_OP = 'UPDATE' AND OLD.status = 'clean' AND proof_changed THEN
   RAISE EXCEPTION 'signature policy inactive' USING ERRCODE = 'NC001';
  END IF;
  RETURN NEW;
 END IF;
 PERFORM files.require_active_signature_policy();
 checked_at := clock_timestamp();
 IF NEW.scan_signature_generation IS NULL
    OR NEW.scan_signature_generation !~ '^[0-9a-f]{64}$'
    OR NEW.scan_engine_version IS DISTINCT FROM files.approved_scan_engine()
    OR NEW.scan_signature_version IS NULL OR NEW.scan_signature_version <= 0
    OR NEW.scan_database_time IS NULL OR NEW.scan_database_time > checked_at
    OR NEW.scan_loaded_at IS NULL OR NEW.scan_loaded_at < NEW.scan_database_time
    OR NEW.scan_completed_at IS NULL OR NEW.scan_completed_at < NEW.scan_loaded_at
    OR NEW.scan_completed_at > checked_at
    OR checked_at >= NEW.scan_database_time + policy.max_age_seconds * interval '1 second'
 THEN RAISE EXCEPTION 'fresh scan evidence required' USING ERRCODE = '23514'; END IF;
 IF TG_WHEN = 'BEFORE' AND TG_OP = 'UPDATE' AND OLD.status = 'clean'
    AND (NEW.scan_completed_at IS NULL OR NEW.scan_completed_at <= OLD.scan_completed_at)
 THEN RAISE EXCEPTION 'new scan evidence required' USING ERRCODE = 'NC003'; END IF;
 RETURN NEW;
END;
$$;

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

COMMIT;
