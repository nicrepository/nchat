\set ON_ERROR_STOP on
-- Connect directly as each provisioned login and pass -v workload=ingest|scanner|verifier|preview.
BEGIN READ ONLY;

WITH principal AS (
 SELECT rolcanlogin AND current_user=session_user
  AND current_user NOT IN ('nchat_app','nchat_file_ingest','nchat_scan_worker','nchat_scan_verifier')
  AND NOT EXISTS (
   SELECT FROM pg_roles AS inherited WHERE pg_has_role(current_user,inherited.oid,'MEMBER')
    AND (inherited.rolsuper OR inherited.rolcreaterole OR inherited.rolcreatedb
      OR inherited.rolreplication OR inherited.rolbypassrls
      OR inherited.rolname IN ('pg_read_all_data','pg_write_all_data'))
  ) AS eligible
 FROM pg_roles WHERE rolname=current_user
), access AS (
 SELECT pg_has_role(current_user,'nchat_app','USAGE') AS app,
  pg_has_role(current_user,'nchat_app','MEMBER') AS app_membership,
  pg_has_role(current_user,'nchat_file_ingest','MEMBER') AS ingest,
  pg_has_role(current_user,'nchat_scan_worker','MEMBER') AS scanner,
  pg_has_role(current_user,'nchat_scan_verifier','MEMBER') AS verifier,
  has_column_privilege('files.attachments','scan_content_sha256','UPDATE') AS seal,
  has_function_privilege('files.claim_scans(integer,double precision)','EXECUTE') AS claim,
  has_function_privilege('files.retry_scan(uuid,uuid,uuid,double precision,text)','EXECUTE') AS retry,
  has_function_privilege('files.persist_scan_receipt(uuid,uuid,uuid,text,text,jsonb)','EXECUTE') AS approve,
  has_function_privilege('files.current_scan_receipt_key(text)','EXECUTE') AS receipt_key,
  EXISTS (SELECT FROM pg_proc WHERE pronamespace='files'::regnamespace
   AND proname IN ('persist_scan_v2','persist_scan_v2_internal','persist_proven_scan','persist_proven_scan_internal')
   AND has_function_privilege(oid,'EXECUTE')) AS legacy_approval
)
SELECT coalesce(eligible AND NOT legacy_approval
 AND has_schema_privilege('files','USAGE') AND NOT has_schema_privilege('files','CREATE')
 AND NOT has_function_privilege('files.enable_scan_receipts(text)','EXECUTE')
 AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='files'::regnamespace
  AND relname IN ('scan_receipt_policy','scan_receipt_keys','scan_receipt_generations','signature_policy','scan_queue_policy')
  AND (has_table_privilege(oid,'DELETE,TRUNCATE,TRIGGER') OR has_any_column_privilege(oid,'INSERT,UPDATE')))
 AND claim=(:'workload'='scanner') AND retry=claim
 AND seal=(:'workload'='ingest')
 AND approve=(:'workload'='verifier') AND receipt_key=approve
 AND CASE :'workload'
  WHEN 'ingest' THEN app AND ingest AND pg_has_role(current_user,'nchat_file_ingest','USAGE') AND NOT scanner AND NOT verifier
  WHEN 'scanner' THEN scanner AND NOT app_membership AND NOT ingest AND NOT verifier
   AND NOT has_any_column_privilege('files.attachments','INSERT,UPDATE')
   AND NOT has_table_privilege('files.attachments','DELETE')
  WHEN 'verifier' THEN verifier AND NOT app_membership AND NOT ingest AND NOT scanner
   AND NOT has_any_column_privilege('files.attachments','SELECT,INSERT,UPDATE')
   AND NOT has_table_privilege('files.attachments','DELETE')
  WHEN 'preview' THEN app AND NOT ingest AND NOT scanner AND NOT verifier
  ELSE false
 END,false) AS identity_valid, :'workload'='verifier' AS verify_readiness
FROM principal CROSS JOIN access
\gset

\if :identity_valid
\else
 DO $$ BEGIN RAISE EXCEPTION 'file receipt runtime identity rejected'; END $$;
\endif
\if :verify_readiness
 SELECT files.scan_verifier_ready() AS ready \gset
 \if :ready
 \else
  DO $$ BEGIN RAISE EXCEPTION 'receipt authority missing active policy, current public key or fresh generation'; END $$;
 \endif
\endif
SELECT current_database() AS database, current_user AS login, :'workload' AS workload, true AS verified;
COMMIT;
