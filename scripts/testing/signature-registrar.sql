-- Registrar authority for files/000025 on an owned, network-none fixture.
-- Run as postgres after all migrations and grant-runtime.sql. Each \connect
-- changes session_user, which the registrar functions use for isolation.
\set ON_ERROR_STOP on
\set VERBOSITY terse

CREATE FUNCTION public.expect_error(label text, statement text, code text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
 BEGIN
  EXECUTE statement;
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> code THEN
   RAISE EXCEPTION '% failed with % (%), expected %', label, SQLSTATE, SQLERRM, code;
  END IF;
  RAISE NOTICE 'refused: % (%)', label, SQLSTATE;
  RETURN;
 END;
 RAISE EXCEPTION 'accepted: %', label;
END $$;
CREATE FUNCTION public.expect_value(label text, statement text, expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
 EXECUTE statement INTO actual;
 IF actual IS DISTINCT FROM expected THEN
  RAISE EXCEPTION '%: got %, expected %', label, actual, expected;
 END IF;
 RAISE NOTICE 'ok: % = %', label, actual;
END $$;

CREATE TABLE public.reg(name text PRIMARY KEY, generation text, engine text, daily bigint, database_time timestamptz);
INSERT INTO public.reg VALUES
 ('g1', encode(sha256('g1'),'hex'), '1.4.7', 100, now()-interval '3 hours'),
 ('g2', encode(sha256('g2'),'hex'), '1.4.7', 101, now()-interval '2 hours'),
 ('g3', encode(sha256('g3'),'hex'), '1.4.7', 102, now()-interval '1 hour'),
 ('g1 conflicting', encode(sha256('g1'),'hex'), '1.4.7', 999, now()-interval '3 hours'),
 ('uppercase', upper(encode(sha256('u'),'hex')), '1.4.7', 103, now()-interval '30 minutes'),
 ('short', 'abc', '1.4.7', 103, now()-interval '30 minutes'),
 ('older engine', encode(sha256('e'),'hex'), '1.4.6', 103, now()-interval '30 minutes'),
 ('zero daily', encode(sha256('z'),'hex'), '1.4.7', 0, now()-interval '30 minutes'),
 ('infinite time', encode(sha256('i'),'hex'), '1.4.7', 103, 'infinity'),
 ('expired', encode(sha256('x'),'hex'), '1.4.7', 150, now()-interval '2 days'),
 ('future', encode(sha256('f'),'hex'), '1.4.7', 160, now()+interval '10 minutes'),
 ('lower daily', encode(sha256('d1'),'hex'), '1.4.7', 99, now()-interval '90 minutes'),
 ('older time', encode(sha256('d2'),'hex'), '1.4.7', 103, now()-interval '150 minutes'),
 ('same daily', encode(sha256('d3'),'hex'), '1.4.7', 101, now()-interval '100 minutes'),
 ('unregistered', encode(sha256('n'),'hex'), '1.4.7', 104, now()-interval '20 minutes');
GRANT SELECT ON public.reg TO PUBLIC;
CREATE FUNCTION public.register_sql(name text) RETURNS text LANGUAGE sql AS $$
 SELECT format('SELECT files.register_signature_generation(%L,%L,%s,%L)', generation, engine, daily, database_time)
 FROM public.reg r WHERE r.name=$1
$$;

UPDATE files.signature_policy SET enabled=true,max_age_seconds=86400,approval_reference='registrar-test';
UPDATE files.scan_queue_policy SET enabled=true,approval_reference='registrar-test';

-- 1. Catalog authority matrix.
DO $$
DECLARE r record;
BEGIN
 IF NOT has_function_privilege('nchat_signature_registrar','files.register_signature_generation(text,text,bigint,timestamptz)','EXECUTE')
    OR NOT has_function_privilege('nchat_signature_registrar','files.retire_superseded_signature_generations(text)','EXECUTE') THEN
  RAISE EXCEPTION 'registrar group lacks its two functions';
 END IF;
 FOR r IN SELECT p.oid::regprocedure AS fn FROM pg_proc p
  WHERE p.pronamespace='files'::regnamespace AND p.prorettype<>'trigger'::regtype
   AND has_function_privilege('nchat_signature_registrar',p.oid,'EXECUTE')
   AND p.proname NOT IN ('register_signature_generation','retire_superseded_signature_generations') LOOP
  RAISE EXCEPTION 'registrar can execute %', r.fn;
 END LOOP;
 FOR r IN SELECT c.oid::regclass AS rel FROM pg_class c WHERE c.relnamespace='files'::regnamespace
  AND (has_table_privilege('nchat_signature_registrar',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR (c.relkind IN ('r','v','p') AND has_any_column_privilege('nchat_signature_registrar',c.oid,'SELECT,INSERT,UPDATE'))) LOOP
  RAISE EXCEPTION 'registrar reaches relation %', r.rel;
 END LOOP;
 IF has_schema_privilege('nchat_signature_registrar','files','CREATE') THEN
  RAISE EXCEPTION 'registrar can create objects in files';
 END IF;
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker','nchat_scan_verifier')
  UNION ALL SELECT 'PUBLIC' LOOP
  IF EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace='files'::regnamespace
   AND p.proname IN ('register_signature_generation','retire_superseded_signature_generations','revoke_signature_generation',
                     'apply_signature_registrar_grants','require_isolated_registrar')
   AND CASE WHEN r.rolname='PUBLIC' THEN EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0)
            ELSE has_function_privilege(r.rolname,p.oid,'EXECUTE') END) THEN
   RAISE EXCEPTION '% can execute a registrar or revocation function', r.rolname;
  END IF;
 END LOOP;
 IF has_function_privilege('nchat_signature_registrar','files.revoke_signature_generation(text,text)','EXECUTE') THEN
  RAISE EXCEPTION 'registrar can revoke';
 END IF;
 RAISE NOTICE 'ok: catalog authority matrix';
END $$;

-- 2. Registrar login: legitimate, idempotent, malformed, stale, future, downgrade.
\connect - nchat_fixture_registrar
SELECT public.expect_value('legitimate registration', public.register_sql('g1'), 'registered');
SELECT public.expect_value('exact duplicate', public.register_sql('g1'), 'already_registered');
SELECT public.expect_error('conflicting metadata', public.register_sql('g1 conflicting'), 'NC008');
SELECT public.expect_error(name, public.register_sql(name), 'NC008') FROM public.reg
 WHERE name IN ('uppercase','short','older engine','zero daily','infinite time','expired','future');
SELECT public.expect_error('null generation', 'SELECT files.register_signature_generation(NULL,''1.4.7'',103,now())', 'NC008');
SELECT public.expect_error('null time', format('SELECT files.register_signature_generation(%L,''1.4.7'',103,NULL)', repeat('c',64)), 'NC008');
SELECT public.expect_value('successor registration', public.register_sql('g2'), 'registered');
SELECT public.expect_error(name, public.register_sql(name), 'NC008') FROM public.reg
 WHERE name IN ('lower daily','older time','same daily');
SELECT public.expect_error('retire unknown generation', format('SELECT files.retire_superseded_signature_generations(%L)', repeat('9',64)), 'NC008');
SELECT public.expect_error('retire null generation', 'SELECT files.retire_superseded_signature_generations(NULL)', 'NC008');
SELECT public.expect_error(label, statement, '42501') FROM (VALUES
 ('read registry', 'SELECT count(*) FROM files.scan_receipt_generations'),
 ('insert registry', format('INSERT INTO files.scan_receipt_generations VALUES (%L,''1.4.7'',1,now())', repeat('7',64))),
 ('update registry', 'UPDATE files.scan_receipt_generations SET valid_until=NULL'),
 ('delete registry', 'DELETE FROM files.scan_receipt_generations'),
 ('approve attachment', 'UPDATE files.attachments SET status=''clean'''),
 ('read attachments', 'SELECT count(*) FROM files.attachments'),
 ('read receipt keys', 'SELECT count(*) FROM files.scan_receipt_keys'),
 ('add receipt key', 'INSERT INTO files.scan_receipt_keys VALUES (''x'',gen_random_bytes(32),now(),now()+interval ''1 hour'')'),
 ('change signature policy', 'UPDATE files.signature_policy SET max_age_seconds=31536000'),
 ('change receipt policy', 'UPDATE files.scan_receipt_policy SET epoch=epoch+1'),
 ('persist receipt', 'SELECT files.persist_scan_receipt(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),''clean'',''x'',''{}''::jsonb)'),
 ('enable receipts', 'SELECT files.enable_scan_receipts(''x'')'),
 ('receipt key lookup', 'SELECT files.current_scan_receipt_key(''x'')'),
 ('revoke generation', format('SELECT files.revoke_signature_generation(%L,''x'')', encode(sha256('g1'),'hex'))),
 ('reapply grants', 'SELECT files.apply_signature_registrar_grants()'),
 ('grant itself approval', 'GRANT EXECUTE ON FUNCTION files.persist_scan_receipt(uuid,uuid,uuid,text,text,jsonb) TO nchat_signature_registrar'),
 ('join verifier', 'GRANT nchat_scan_verifier TO nchat_fixture_registrar'),
 ('become verifier', 'SET ROLE nchat_scan_verifier'),
 ('create in files', 'CREATE TABLE files.registrar_probe(id int)')
) AS forbidden(label, statement);

-- 3. Identities outside the group, or holding a second runtime role.
\connect - nchat_fixture_norole
SELECT public.expect_error('login without registrar role', public.register_sql('g3'), '42501');
\connect - nchat_fixture_verifier
SELECT public.expect_error('verifier registers', public.register_sql('g3'), '42501');
\connect - nchat_fixture_dual
SELECT public.expect_error('registrar that is also verifier', public.register_sql('g3'), 'NC008');
SELECT public.expect_error('dual identity retires', format('SELECT files.retire_superseded_signature_generations(%L)', encode(sha256('g2'),'hex')), 'NC008');
\connect - postgres

DO $$ BEGIN
 IF (SELECT count(*) FROM files.scan_receipt_generations) <> 2
    OR NOT EXISTS (SELECT FROM files.scan_receipt_generations g JOIN public.reg r ON r.generation=g.generation
     WHERE r.name='g2' AND g.registered_by='nchat_fixture_registrar' AND g.previous_generation=encode(sha256('g1'),'hex')
      AND g.valid_until IS NULL AND g.revoked_at IS NULL)
 THEN RAISE EXCEPTION 'registration metadata or failed-attempt isolation is wrong'; END IF;
 RAISE NOTICE 'ok: metadata recorded and rejected attempts left no rows';
END $$;

-- 4. Receipt authority honours registration, overlap, expiry and revocation.
INSERT INTO files.scan_receipt_keys VALUES ('fixture',gen_random_bytes(32),now()-interval '1 hour',now()+interval '1 hour');
SET ROLE nchat_migrator;
SELECT files.enable_scan_receipts('registrar-test');
RESET ROLE;

CREATE TABLE public.att(name text PRIMARY KEY, attachment uuid, workspace uuid, claim uuid, digest bytea);
GRANT SELECT, UPDATE ON public.att TO PUBLIC;
CREATE FUNCTION public.payload(att_name text, gen_name text) RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('iss','nchat-clamav-guardian','attachment',a.attachment,'workspace',a.workspace,
  'claim',a.claim,'verdict','clean','digest',encode(a.digest,'hex'),'size',16,'epoch',1,'format',1,
  'generation',r.generation,'engine',r.engine,'daily',r.daily,'database',r.database_time,
  'loaded',now()-interval '1 minute','completed',t,'expires',t+interval '30 seconds')
 FROM public.att a, public.reg r, LATERAL (SELECT clock_timestamp() AS t) c WHERE a.name=att_name AND r.name=gen_name
$$;
CREATE FUNCTION public.persist_sql(att_name text, gen_name text) RETURNS text LANGUAGE sql AS $$
 SELECT format('SELECT result_outcome FROM files.persist_scan_receipt(%L,%L,%L,''clean'',''fixture'',%L)',
  attachment, workspace, claim, public.payload(att_name, gen_name)) FROM public.att WHERE name=att_name
$$;

\set att a1
\ir signature-registrar-attempt.sql

\connect - nchat_fixture_registrar
SELECT public.expect_value('register N+1', public.register_sql('g3'), 'registered');
SELECT public.expect_value('Guardian loaded N: retire older', format('SELECT files.retire_superseded_signature_generations(%L)', encode(sha256('g2'),'hex')), '1');
SELECT public.expect_value('retirement is idempotent', format('SELECT files.retire_superseded_signature_generations(%L)', encode(sha256('g2'),'hex')), '0');
\connect - postgres
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM files.scan_receipt_generations g JOIN public.reg r USING (generation)
   WHERE r.name='g1' AND g.valid_until BETWEEN now()+interval '14 minutes' AND clock_timestamp()+interval '15 minutes')
    OR EXISTS (SELECT FROM files.scan_receipt_generations g JOIN public.reg r USING (generation)
   WHERE r.name IN ('g2','g3') AND g.valid_until IS NOT NULL)
 THEN RAISE EXCEPTION 'retirement window is not the bounded overlap'; END IF;
 RAISE NOTICE 'ok: N-1 retired with a 15 minute overlap, N and N+1 open';
END $$;
SET ROLE nchat_scan_verifier;
SELECT public.expect_value('N-1 accepted during overlap', public.persist_sql('a1','g1'), 'applied');
RESET ROLE;

\set att a2
\ir signature-registrar-attempt.sql
-- The overlap ends: the owner moves the deadline instead of sleeping 15 minutes.
UPDATE files.scan_receipt_generations SET valid_until=clock_timestamp()-interval '1 second'
 WHERE generation=encode(sha256('g1'),'hex');
SET ROLE nchat_migrator;
SELECT files.revoke_signature_generation(encode(sha256('g3'),'hex'), 'registrar test: compromised mirror');
SELECT public.expect_error('revocation without reason', format('SELECT files.revoke_signature_generation(%L,'' '')', encode(sha256('g2'),'hex')), 'NC008');
SELECT public.expect_error('revoke unknown generation', format('SELECT files.revoke_signature_generation(%L,''x'')', repeat('8',64)), 'NC008');
RESET ROLE;
SET ROLE nchat_scan_verifier;
SELECT public.expect_error('expired N-1 receipt', public.persist_sql('a2','g1'), 'NC007');
SELECT public.expect_error('revoked generation receipt', public.persist_sql('a2','g3'), 'NC007');
SELECT public.expect_error('unregistered generation receipt', public.persist_sql('a2','unregistered'), 'NC007');
SELECT public.expect_value('current generation accepted', public.persist_sql('a2','g2'), 'applied');
SELECT public.expect_value('verifier ready with current generation', 'SELECT files.scan_verifier_ready()::text', 'true');
RESET ROLE;

-- 5. Revocation is permanent.
\connect - nchat_fixture_registrar
SELECT public.expect_error('re-register revoked generation', public.register_sql('g3'), 'NC008');
SELECT public.expect_error('retire from revoked generation', format('SELECT files.retire_superseded_signature_generations(%L)', encode(sha256('g3'),'hex')), 'NC008');
\connect - postgres
SET ROLE nchat_migrator;
SELECT public.expect_error('reopen revoked', format('UPDATE files.scan_receipt_generations SET revoked_at=NULL,revoked_by=NULL,revocation_reason=NULL WHERE generation=%L', encode(sha256('g3'),'hex')), 'NC008');
SELECT public.expect_error('extend revoked', format('UPDATE files.scan_receipt_generations SET valid_until=now()+interval ''1 day'' WHERE generation=%L', encode(sha256('g3'),'hex')), 'NC008');
SELECT public.expect_error('delete revoked', format('DELETE FROM files.scan_receipt_generations WHERE generation=%L', encode(sha256('g3'),'hex')), 'NC008');
SELECT public.expect_error('truncate registry with revocations', 'TRUNCATE files.scan_receipt_generations', 'NC008');
SELECT public.expect_error('rewrite identity', format('UPDATE files.scan_receipt_generations SET engine=''1.4.6'' WHERE generation=%L', encode(sha256('g2'),'hex')), 'NC008');
SELECT files.revoke_signature_generation(encode(sha256('g3'),'hex'), 'idempotent repeat');
SELECT files.revoke_signature_generation(encode(sha256('g2'),'hex'), 'registrar test: last valid generation');
RESET ROLE;
SET ROLE nchat_scan_verifier;
SELECT public.expect_value('verifier unready without a valid generation', 'SELECT files.scan_verifier_ready()::text', 'false');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT revocation_reason FROM files.scan_receipt_generations WHERE generation=encode(sha256('g3'),'hex'))
    <> 'registrar test: compromised mirror' THEN
  RAISE EXCEPTION 'repeated revocation rewrote the record';
 END IF;
END $$;
SELECT 'signature registrar SQL checks passed' AS result;
