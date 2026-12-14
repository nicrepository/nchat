-- 000027_scan_unreached_capacity.up.sql
-- Issue #1308: a retry whose connection to the Guardian was never established
-- gives its global scan capacity back at once.
--
-- 000022 keeps a reservation through every retry on purpose: a timeout, a
-- dropped stream or a 503 may leave the daemon still scanning an orphaned
-- stream, and only a fenced terminal transition proves the work finished. A
-- refused connection is different: the scanner client tags it ErrNotReached
-- and the worker reports it as 'clamd_unreached', because no byte reached the
-- Guardian or the daemon. Holding the slot for the lease plus 450 s then only
-- stalls the queue: on 14/12/2026, with max_scans = 1, scans resumed eleven
-- minutes after the Guardian was back.
--
-- Only that reason releases, and only the reservation of the attempt being
-- retried (same attachment, same claim token, checked by lock_scan_attempt
-- before anything is written). Every other reason behaves exactly as before.

BEGIN;

-- Not callable by any runtime role: only retry_scan reaches it, after
-- lock_scan_attempt has proven the caller holds this attempt's claim token.
CREATE FUNCTION files.release_unreached_scan_capacity(p_id uuid,p_token uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
 DELETE FROM files.scan_capacity_reservations WHERE attachment_id=p_id AND attempt_id=p_token;
$$;
REVOKE ALL ON FUNCTION files.release_unreached_scan_capacity(uuid,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION files.retry_scan(p_id uuid,p_workspace uuid,p_token uuid,p_delay_seconds double precision,p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,files,pg_temp AS $$
DECLARE target files.attachments%ROWTYPE;
BEGIN
 target := files.lock_scan_attempt(p_id,p_workspace,p_token);
 IF target.status<>'pending_scan' THEN RETURN false; END IF;
 IF p_delay_seconds IS NULL OR p_delay_seconds<10 OR p_delay_seconds>2640
    OR p_error IS NULL OR p_error NOT IN ('storage_read','decrypt','unsupported_policy','clamd_unavailable',
      'clamd_unreached','clamd_protocol','clamd_stream_too_large','timeout','canceled','database','signature_policy') THEN
  RAISE EXCEPTION 'invalid retry parameters' USING ERRCODE='22023';
 END IF;
 UPDATE files.attachments SET scan_next_attempt_at=clock_timestamp()+p_delay_seconds*interval '1 second',
  scan_lease_until=NULL,scan_claim_token = NULL,scan_last_error=p_error,scan_failed_at=clock_timestamp(),
  updated_at=now() WHERE id=p_id;
 IF p_error='clamd_unreached' THEN
  PERFORM files.release_unreached_scan_capacity(p_id,p_token);
 END IF;
 RETURN true;
END $$;

COMMIT;
