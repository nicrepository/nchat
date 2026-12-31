-- Issue #1226 (epic #687, decisions A-7 and T-5): removing the exposures of an
-- account that was deleted for good, and keeping them removed.
--
-- The barrier. A write of exposures is authorized by the snapshot of its own
-- statement (T-2), so one authorized before the deletion could still insert after
-- a removal that found nothing left. Both sides therefore meet on an advisory
-- lock of that reader alone:
--   * a write takes it shared, before its first row, and only then looks at the
--     account again, in a snapshot taken after the lock;
--   * the removal takes it exclusively, once per batch.
-- A write that got the lock first ends before the removal looks for rows, and one
-- that gets it later sees the account deleted and stores nothing. No other
-- reader waits. It is a trigger, so a release that never heard of it obeys too.
--
-- Lock order: the reader's advisory lock, then rows of message_exposure. The
-- removal skips rows somebody else holds, which can only be the deletion of their
-- conversation, instead of waiting for it in an order of its own.
--
-- Deleted for good is not suspended, nor the reversible soft delete: the row is
-- gone, or it is 'deleted' with deleted_at and anonymized_at both set.
-- PL/pgSQL and not SQL, so that auth.users is resolved when they run.
--
-- The index. CREATE INDEX holds SHARE (writes wait, reads continue) for the
-- build; the table is empty while the capability is off. If it ever is not, build
-- it CONCURRENTLY before the deploy, as 000079 describes: IF NOT EXISTS then
-- skips it.
--
-- Blue/Green: additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS message_exposure_user_idx ON chat.message_exposure (user_id);

CREATE FUNCTION chat.account_permanently_deleted(p_user_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
    RETURN NOT EXISTS (
        SELECT 1 FROM auth.users u
        WHERE u.id = p_user_id
          AND NOT (u.status = 'deleted' AND u.deleted_at IS NOT NULL AND u.anonymized_at IS NOT NULL));
END;
$$;

-- Outside READ COMMITTED the second look would use the old snapshot.
CREATE FUNCTION chat.message_exposure_reader_barrier() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'exposures are written under READ COMMITTED only';
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('message_exposure:' || NEW.user_id::text, 0));
    IF chat.account_permanently_deleted(NEW.user_id) THEN
        RETURN NULL;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER message_exposure_reader_barrier BEFORE INSERT ON chat.message_exposure
    FOR EACH ROW EXECUTE FUNCTION chat.message_exposure_reader_barrier();

-- Removes up to p_limit rows of the reader, in every workspace, and returns the
-- conversations they were in. No row means there is nothing left it can remove.
CREATE FUNCTION chat.remove_deleted_account_exposures(p_user_id uuid, p_limit integer)
RETURNS TABLE (workspace_id uuid, channel_id uuid, dm_conversation_id uuid)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'exposures are removed under READ COMMITTED only';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('message_exposure:' || p_user_id::text, 0));
    IF chat.account_permanently_deleted(p_user_id) IS NOT TRUE THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'the account was not permanently deleted';
    END IF;
    RETURN QUERY
        WITH removed AS (
            DELETE FROM chat.message_exposure e
            WHERE e.ctid = ANY (ARRAY(
                SELECT r.ctid FROM chat.message_exposure r WHERE r.user_id = p_user_id
                LIMIT p_limit FOR UPDATE SKIP LOCKED))
            RETURNING e.workspace_id, e.channel_id, e.dm_conversation_id)
        SELECT DISTINCT r.workspace_id, r.channel_id, r.dm_conversation_id FROM removed r;
END;
$$;

COMMIT;
