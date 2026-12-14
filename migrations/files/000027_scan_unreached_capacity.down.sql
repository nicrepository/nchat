-- 000027_scan_unreached_capacity.down.sql
-- Restores the 000021 retry_scan: every retry keeps its capacity until it
-- expires. A worker that still reports 'clamd_unreached' is refused with 22023
-- (invalid retry parameters), and its row is claimed again once the lease ends.

BEGIN;

CREATE OR REPLACE FUNCTION files.retry_scan(p_id uuid,p_workspace uuid,p_token uuid,p_delay_seconds double precision,p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE target files.attachments%ROWTYPE;
BEGIN
 target := files.lock_scan_attempt(p_id,p_workspace,p_token);
 IF target.status<>'pending_scan' THEN RETURN false; END IF;
 IF p_delay_seconds IS NULL OR p_delay_seconds<10 OR p_delay_seconds>2640
    OR p_error IS NULL OR p_error NOT IN ('storage_read','decrypt','unsupported_policy','clamd_unavailable',
      'clamd_protocol','clamd_stream_too_large','timeout','canceled','database','signature_policy') THEN
  RAISE EXCEPTION 'invalid retry parameters' USING ERRCODE='22023';
 END IF;
 UPDATE files.attachments SET scan_next_attempt_at=clock_timestamp()+p_delay_seconds*interval '1 second',
  scan_lease_until=NULL,scan_claim_token = NULL,scan_last_error=p_error,scan_failed_at=clock_timestamp(),
  updated_at=now() WHERE id=p_id;
 RETURN true;
END $$;

DROP FUNCTION files.release_unreached_scan_capacity(uuid,uuid);

COMMIT;
