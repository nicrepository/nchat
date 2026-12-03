\set ON_ERROR_STOP on
CREATE TEMP TABLE fixture (key bytea, attachment uuid, workspace uuid, claim uuid, digest bytea, generation text, database_time timestamptz);
INSERT INTO fixture VALUES (gen_random_bytes(32),gen_random_uuid(),gen_random_uuid(),
 gen_random_uuid(),sha256(convert_to('isolated fixture','UTF8')),repeat('a',64),now()-interval '1 hour');

-- This fixture models the boundary after independent signature verification.
-- The real verifier and JWS are exercised by clamav-efficacy-isolated.sh.
CREATE FUNCTION pg_temp.payload() RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('iss','nchat-clamav-guardian',
  'attachment',attachment,'workspace',workspace,'claim',claim,'verdict','clean',
  'digest',encode(digest,'hex'),'size',16,'epoch',1,'format',1,'generation',generation,
  'engine','1.4.7','daily',1,'database',database_time,'loaded',now()-interval '1 minute',
  'completed',t,'expires',t+interval '30 seconds')
 FROM fixture CROSS JOIN LATERAL (SELECT clock_timestamp() AS t) checked
$$;

-- Reversible expansion preserves N while no activation has taken place.
SELECT EXISTS (SELECT FROM files.scan_receipt_policy WHERE NOT enabled) AS preparing \gset
\if :preparing
\else
\quit 1
\endif

SET ROLE nchat_scan_verifier;
DO $$ BEGIN
 IF files.scan_verifier_ready() THEN RAISE EXCEPTION 'verifier ready before policy activation'; END IF;
END $$;
RESET ROLE;

INSERT INTO files.scan_receipt_keys SELECT 'fixture',key,now()-interval '1 hour',now()+interval '1 hour' FROM fixture;
-- Registered generations are immutable (files/000025), so each refusal case adds
-- its own row instead of editing one: first only an older engine, then only an
-- expired approved-engine generation, then the policy window that admits it.
INSERT INTO files.scan_receipt_generations SELECT repeat('b',64),'1.4.6',1,database_time FROM fixture;
UPDATE files.signature_policy SET enabled=true,max_age_seconds=7200,approval_reference='isolated-test';
UPDATE files.scan_queue_policy SET enabled=true,approval_reference='isolated-test';
SET ROLE nchat_migrator;
DO $$ BEGIN
 BEGIN
  PERFORM files.enable_scan_receipts('wrong-engine');
  RAISE EXCEPTION 'activation accepted a generation from an older engine';
 EXCEPTION WHEN SQLSTATE 'NC007' THEN
  RAISE NOTICE 'activation refused with only older-engine generations';
 END;
END $$;
RESET ROLE;
INSERT INTO files.scan_receipt_generations SELECT generation,'1.4.7',1,database_time FROM fixture;
UPDATE files.signature_policy SET max_age_seconds=60;
SET ROLE nchat_migrator;
DO $$ BEGIN
 BEGIN
  PERFORM files.enable_scan_receipts('stale-generation');
  RAISE EXCEPTION 'activation accepted only expired generations';
 EXCEPTION WHEN SQLSTATE 'NC007' THEN
  RAISE NOTICE 'activation refused with only expired generations';
 END;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF files.scan_receipts_enabled()
    OR NOT has_function_privilege('nchat_app','files.claim_scans(integer,double precision)','EXECUTE') THEN
  RAISE EXCEPTION 'failed activation changed the previous authority';
 END IF;
END $$;
UPDATE files.signature_policy SET max_age_seconds=7200;
SELECT files.enable_scan_receipts('isolated-test');

SET ROLE nchat_scan_verifier;
DO $$ BEGIN
 IF NOT files.scan_verifier_ready() THEN RAISE EXCEPTION 'verifier unready with all prerequisites'; END IF;
END $$;
RESET ROLE;
SET ROLE nchat_app;
DO $$ BEGIN
 BEGIN
  PERFORM files.scan_verifier_ready();
  RAISE EXCEPTION 'shared identity accessed verifier readiness';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
RESET ROLE;

-- Seed a real quarantined row; only authorized ingest may set its seal.
INSERT INTO files.attachments (id,workspace_id,uploader_id,destination_kind,channel_id,original_filename,
 declared_mime,storage_provider,storage_object_key,envelope_version,dek_wrap_version)
 SELECT attachment,workspace,gen_random_uuid(),'channel',gen_random_uuid(),'fixture.txt',
 'text/plain','seaweedfs','fixture/object',1,2 FROM fixture;
GRANT SELECT ON fixture TO nchat_file_ingest, nchat_app;
SET ROLE nchat_file_ingest;
UPDATE files.attachments SET scan_content_sha256=(SELECT digest FROM fixture), size_bytes=16,
 ciphertext_size_bytes=64, wrapped_dek=decode('01','hex'), kek_key_id='fixture',
 format_policy_version=1, status='pending_scan',uploaded_at=now()
 WHERE id=(SELECT attachment FROM fixture);
RESET ROLE;
GRANT UPDATE(claim) ON fixture TO nchat_scan_worker;
SET ROLE nchat_scan_worker;
UPDATE fixture SET claim=(SELECT scan_claim_token FROM files.claim_scans(1,330));
RESET ROLE;

INSERT INTO files.scan_receipt_keys SELECT 'retired',gen_random_bytes(32),now()-interval '2 hours',now()-interval '1 hour' FROM fixture;
INSERT INTO files.scan_receipt_keys SELECT 'successor',gen_random_bytes(32),now()-interval '1 minute',now()+interval '1 hour' FROM fixture;
CREATE TEMP TABLE samples(name text, kid text, payload jsonb);
INSERT INTO samples
 SELECT name,'fixture',pg_temp.payload()||changed FROM (VALUES
  ('expired','{"completed":"2000-01-01T00:00:00Z","expires":"2000-01-01T00:00:30Z"}'::jsonb),
  ('future',jsonb_build_object('completed',now()+interval '2 minutes')),
  ('timestamp syntax','{"completed":"invalid"}'),
  ('generation',jsonb_build_object('generation',repeat('b',64))),
  ('daily','{"daily":2}'),
  ('attachment',jsonb_build_object('attachment',gen_random_uuid())),
  ('workspace',jsonb_build_object('workspace',gen_random_uuid())),
  ('claim',jsonb_build_object('claim',gen_random_uuid())),
  ('digest',jsonb_build_object('digest',repeat('e',64))),
  ('size','{"size":17}'),
  ('verdict','{"verdict":"rejected"}'),
  ('epoch','{"epoch":2}'),
  ('format','{"format":0}')
 ) AS rejection(name,changed)
 UNION ALL SELECT 'omitted receipt','fixture',NULL
 UNION ALL SELECT 'retired public key','retired',pg_temp.payload()
 UNION ALL SELECT 'unknown public key','unknown',pg_temp.payload();

GRANT SELECT (attachment,workspace,claim) ON fixture TO nchat_scan_worker, nchat_scan_verifier;
GRANT SELECT ON samples TO nchat_scan_verifier;
SET ROLE nchat_scan_verifier;
DO $$
DECLARE specimen record; target record;
BEGIN
 SELECT attachment,workspace,claim INTO target FROM fixture;
 FOR specimen IN SELECT * FROM samples LOOP
  BEGIN
   PERFORM files.persist_scan_receipt(target.attachment,target.workspace,target.claim,'clean',specimen.kid,specimen.payload);
   RAISE EXCEPTION 'invalid receipt accepted: %', specimen.name;
  EXCEPTION WHEN SQLSTATE 'NC007' THEN
   RAISE NOTICE 'rejected %', specimen.name;
  END;
 END LOOP;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT status FROM files.attachments WHERE id=(SELECT attachment FROM fixture)) <> 'pending_scan' THEN
  RAISE EXCEPTION 'quarantine was changed by invalid receipts';
 END IF;
END $$;

SET ROLE nchat_app;
DO $$
BEGIN
 BEGIN
  UPDATE files.attachments SET scan_content_sha256=sha256('invalid'::bytea) WHERE id=(SELECT attachment FROM fixture);
  RAISE EXCEPTION 'shared identity wrote the digest';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  UPDATE files.attachments SET status='clean' WHERE id=(SELECT attachment FROM fixture);
  RAISE EXCEPTION 'shared identity approved via a direct update';
 EXCEPTION WHEN SQLSTATE 'NC004' OR SQLSTATE '23514' OR insufficient_privilege THEN NULL;
 END;
 BEGIN
  PERFORM files.persist_scan_receipt(attachment,workspace,claim,'clean',NULL,NULL) FROM fixture;
  RAISE EXCEPTION 'shared identity invoked approval';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  UPDATE files.attachments SET storage_object_key='fixture/substitute' WHERE id=(SELECT attachment FROM fixture);
  RAISE EXCEPTION 'shared identity rewrote the sealed object';
 EXCEPTION WHEN SQLSTATE 'NC007' THEN NULL;
 END;
END $$;
RESET ROLE;

CREATE TEMP TABLE stale AS SELECT claim,pg_temp.payload() AS payload FROM fixture;
GRANT SELECT ON stale TO nchat_scan_verifier;
SET ROLE nchat_scan_worker;
SELECT files.retry_scan(attachment,workspace,claim,10,'signature_policy') FROM fixture;
RESET ROLE;
-- Advance only the test scheduling timestamps rather than sleeping through
-- the retry delay and the capacity reservation for the earlier engine.
SET ROLE nchat_migrator;
UPDATE files.attachments SET scan_next_attempt_at=clock_timestamp()-interval '1 second' WHERE status='pending_scan';
UPDATE files.scan_capacity_reservations SET reserved_until=clock_timestamp()-interval '1 second';
RESET ROLE;
SET ROLE nchat_scan_worker;
UPDATE fixture SET claim=(SELECT scan_claim_token FROM files.claim_scans(1,330));
RESET ROLE;
SET ROLE nchat_scan_verifier;
DO $$
DECLARE current_attempt record;
BEGIN
 SELECT attachment,workspace,claim INTO current_attempt FROM fixture;
 BEGIN
  PERFORM files.persist_scan_receipt(current_attempt.attachment,current_attempt.workspace,(SELECT claim FROM stale),'clean','fixture',(SELECT payload FROM stale));
  RAISE EXCEPTION 'stale claim approved';
 EXCEPTION WHEN SQLSTATE 'NC005' THEN RAISE NOTICE 'old claim refused after retry'; END;
 BEGIN
  PERFORM files.persist_scan_receipt(current_attempt.attachment,current_attempt.workspace,current_attempt.claim,'clean','fixture',(SELECT payload FROM stale));
  RAISE EXCEPTION 'stale receipt rebound to a new claim';
 EXCEPTION WHEN SQLSTATE 'NC007' THEN RAISE NOTICE 'old receipt refused under new claim'; END;
END $$;
RESET ROLE;

-- Retire the first key after the overlap, then use the distinct successor.
UPDATE files.scan_receipt_keys SET revoked=true WHERE kid='fixture';
DO $$ BEGIN
 BEGIN
  UPDATE files.scan_receipt_keys SET revoked=false WHERE kid='fixture';
  RAISE EXCEPTION 'retired verification key was reactivated';
 EXCEPTION WHEN SQLSTATE 'NC007' THEN NULL; END;
END $$;
CREATE TEMP TABLE valid AS SELECT pg_temp.payload() AS payload;
GRANT SELECT ON valid TO nchat_scan_verifier;
UPDATE files.signature_policy SET max_age_seconds=60;
SET ROLE nchat_scan_verifier;
DO $$
BEGIN
 BEGIN
  PERFORM files.persist_scan_receipt(attachment,workspace,claim,'clean','successor',(SELECT payload FROM valid)) FROM fixture;
  RAISE EXCEPTION 'expired generation approved';
 EXCEPTION WHEN check_violation THEN RAISE NOTICE 'expired generation refused by current policy'; END;
END $$;
RESET ROLE;
UPDATE files.signature_policy SET max_age_seconds=7200;
SET ROLE nchat_scan_verifier;
DO $$
DECLARE target record; result record;
BEGIN
 SELECT attachment,workspace,claim INTO target FROM fixture;
 SELECT * INTO result FROM files.persist_scan_receipt(target.attachment,target.workspace,target.claim,'clean','successor',(SELECT payload FROM valid));
 IF result.result_status <> 'clean' OR result.result_outcome <> 'applied' THEN
  RAISE EXCEPTION 'verified receipt did not commit the approval';
 END IF;
 BEGIN
  PERFORM files.persist_scan_receipt(target.attachment,target.workspace,target.claim,'clean','successor',(SELECT payload FROM valid));
  RAISE EXCEPTION 'committed receipt was replayed';
 EXCEPTION WHEN SQLSTATE 'NC005' THEN NULL;
 END;
END $$;
RESET ROLE;
