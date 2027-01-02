\set ON_ERROR_STOP on

-- Issue #1226: invalidate every access context issued so far, by giving each
-- workspace a new mark. No receipt, policy or session is changed; clients get a
-- new context with their next sidebar.
--
-- Run it as nchat_migrator, before traffic is admitted, after anything the
-- triggers of chat/000087 did not see: a dump or snapshot restore, a point in
-- time recovery, a TRUNCATE, or maintenance under session_replication_role =
-- replica. Repeating it is harmless.
--
-- It also closes the collection of exposures (chat/000089), and opening it again
-- will need the reference of this recovery: the value a restore brings back is not
-- an authorization.
BEGIN;
SET LOCAL lock_timeout = '5s';
INSERT INTO chat.access_marks AS m (scope_id)
SELECT id FROM chat.workspaces ORDER BY id
ON CONFLICT (scope_id, user_id) DO UPDATE SET mark = EXCLUDED.mark;
-- A restored database may be older than the gate; the migration creates it closed.
DO $$ BEGIN
    IF to_regclass('chat.exposure_gate') IS NOT NULL THEN
        PERFORM chat.close_exposure_collection('recovery', true);
    END IF;
END $$;
COMMIT;
