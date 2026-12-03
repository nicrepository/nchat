-- Run after migrations and the official grant hook, against an owned fixture.
\set ON_ERROR_STOP on
DO $$
BEGIN
 IF EXISTS (
  SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='files' AND p.proname IN ('persist_proven_scan','persist_proven_scan_internal',
                                          'persist_scan_v2','persist_scan_v2_internal','persist_scan_receipt')
   AND has_function_privilege('nchat_app',p.oid,'EXECUTE')
 ) THEN
  RAISE EXCEPTION 'SEC3-RED-01/02: generic application role retains approval authority';
 END IF;
END $$;

DO $$
BEGIN
 IF to_regclass('files.scan_receipt_policy') IS NULL THEN RETURN; END IF;
 IF EXISTS (
  SELECT FROM pg_roles r
  WHERE r.rolname IN ('nchat_app','nchat_file_ingest','nchat_scan_worker') AND
   (has_schema_privilege(r.oid,'files','CREATE')
    OR has_table_privilege(r.oid,'files.scan_receipt_keys','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege(r.oid,'files.scan_receipt_policy','INSERT,UPDATE,DELETE')
    OR has_table_privilege(r.oid,'files.scan_receipt_generations','INSERT,UPDATE,DELETE')
    OR has_function_privilege(r.oid,'files.current_scan_receipt_key(text)','EXECUTE')
    OR has_function_privilege(r.oid,'files.enable_scan_receipts(text)','EXECUTE'))
 ) THEN
  RAISE EXCEPTION 'runtime identity reaches private receipt authority';
 END IF;
 IF has_table_privilege('nchat_scan_worker','files.attachments','INSERT,UPDATE,DELETE')
    OR has_column_privilege('nchat_scan_worker','files.attachments','scan_content_sha256','UPDATE')
    OR has_function_privilege('nchat_file_ingest','files.persist_scan_receipt(uuid,uuid,uuid,text,text,jsonb)','EXECUTE')
    OR has_table_privilege('nchat_scan_verifier','files.attachments','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('nchat_scan_verifier','files.scan_receipt_keys','SELECT,INSERT,UPDATE,DELETE')
    OR has_function_privilege('nchat_scan_verifier','files.claim_scans(integer,double precision)','EXECUTE')
    OR NOT has_function_privilege('nchat_scan_verifier','files.persist_scan_receipt(uuid,uuid,uuid,text,text,jsonb)','EXECUTE') THEN
  RAISE EXCEPTION 'receipt consumer can write the seal or ingest can approve';
 END IF;
 RAISE NOTICE 'receipt authority, seal, and schema ACLs remained isolated';
END $$;

DO $$ BEGIN
 IF to_regclass('files.scan_receipt_policy') IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT FROM pg_proc
  WHERE pronamespace='files'::regnamespace AND proname IN ('persist_scan_receipt','persist_verified_scan')
   AND has_function_privilege('nchat_scan_worker',oid,'EXECUTE')) THEN
  RAISE EXCEPTION 'CRYPTO-RED-07: scan worker retains final approval privilege';
 END IF;
END $$;
