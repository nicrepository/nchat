-- Issue #1226 (epic #687, decisions A-8, T-1, T-2 and T-4): the read receipt
-- policy of a workspace, and the marks that tell an access from one revoked since.
--
-- Policy. One mode per workspace, 'disabled' for existing and new ones alike, and
-- a separate switch for listing readers by name in groups and channels. The names
-- switch never widens the mode: a type the mode leaves out has no receipts at all.
-- Vocabulary: libs/go/platform/readreceiptpolicy.
--
-- Marks. A row says only "the access under this scope was cut at some point", by
-- a random value replaced every time: no date, reason or count, so it is not a
-- history of anybody's memberships. A scope has one row however often it changes:
--   (conversation, reader)  the reader's membership ended or changed
--   (workspace, reader)     their role or status in the workspace changed
--   (conversation, nil)     archived, reopened, or its visibility changed
--   (workspace, nil)        its status or this policy changed
--   (reader, nil)           the account's status changed or it was deleted
-- The access context a sidebar issues is a digest that covers all five, plus the
-- session, so replacing any of them invalidates what was issued before. There are
-- no foreign keys on purpose: a mark outlives the membership it is about.
--
-- They are written by triggers, in the transaction that cuts the access, so
-- releases that never heard of them and SQL typed by an operator count too. Each
-- mark belongs to one base row, already locked by that transaction, so they add
-- no lock two transactions could take in opposite orders. TRUNCATE and
-- session_replication_role = replica skip them, and a restore brings old values
-- back: after any of those, run scripts/db/invalidate-exposure-contexts.sql.
--
-- Blue/Green: additive. An older release never names the columns or the table.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.workspaces
    ADD COLUMN read_receipts_mode TEXT NOT NULL DEFAULT 'disabled'
        CONSTRAINT workspaces_read_receipts_mode_check
        CHECK (read_receipts_mode IN ('disabled', 'direct', 'direct_and_groups', 'direct_groups_and_channels')),
    ADD COLUMN read_receipts_reader_names BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE chat.access_marks (
    scope_id UUID NOT NULL,
    user_id  UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
    mark     UUID NOT NULL DEFAULT gen_random_uuid(),
    CONSTRAINT access_marks_pkey PRIMARY KEY (scope_id, user_id)
);

-- Every workspace always has one: without it there is no valid context, and with
-- it a context cannot be computed from ids the reader already knows.
INSERT INTO chat.access_marks (scope_id) SELECT id FROM chat.workspaces;

-- SECURITY DEFINER: the runtime roles may read marks and not write them, and a
-- missing grant must never make a revocation fail.
CREATE FUNCTION chat.rotate_access_mark() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_scope uuid;
    v_user  uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'channel_members' THEN v_scope := OLD.channel_id; v_user := OLD.user_id;
        WHEN 'dm_members' THEN v_scope := OLD.conversation_id; v_user := OLD.user_id;
        WHEN 'workspace_members' THEN v_scope := OLD.workspace_id; v_user := OLD.user_id;
        ELSE IF TG_OP = 'INSERT' THEN v_scope := NEW.id; ELSE v_scope := OLD.id; END IF;
    END CASE;
    -- A membership removed by the deletion of what it belongs to: that deletion
    -- left its own mark, and one per member would only pile up.
    IF TG_OP = 'DELETE' AND (
        TG_TABLE_NAME = 'channel_members' AND NOT EXISTS (SELECT 1 FROM chat.channels WHERE id = v_scope)
        OR TG_TABLE_NAME = 'dm_members' AND NOT EXISTS (SELECT 1 FROM chat.dm_conversations WHERE id = v_scope)
        OR TG_TABLE_NAME = 'workspace_members' AND NOT EXISTS (SELECT 1 FROM chat.workspaces WHERE id = v_scope)
    ) THEN
        RETURN NULL;
    END IF;
    INSERT INTO chat.access_marks AS m (scope_id, user_id) VALUES (v_scope, v_user)
    ON CONFLICT (scope_id, user_id) DO UPDATE SET mark = EXCLUDED.mark;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION chat.rotate_access_mark() FROM PUBLIC;

-- WHEN and not UPDATE OF: a BEFORE trigger may change a column the statement did
-- not name, and an update that changes none of these must not write anything.
CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.channel_members FOR EACH ROW
    WHEN ((OLD.channel_id, OLD.user_id) IS DISTINCT FROM (NEW.channel_id, NEW.user_id))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON chat.channel_members FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.dm_members FOR EACH ROW
    WHEN ((OLD.conversation_id, OLD.user_id, OLD.status) IS DISTINCT FROM (NEW.conversation_id, NEW.user_id, NEW.status))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON chat.dm_members FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.workspace_members FOR EACH ROW
    WHEN ((OLD.workspace_id, OLD.user_id, OLD.role, OLD.status) IS DISTINCT FROM (NEW.workspace_id, NEW.user_id, NEW.role, NEW.status))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON chat.workspace_members FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.channels FOR EACH ROW
    WHEN ((OLD.id, OLD.workspace_id, OLD.type, OLD.status) IS DISTINCT FROM (NEW.id, NEW.workspace_id, NEW.type, NEW.status))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON chat.channels FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.dm_conversations FOR EACH ROW
    WHEN ((OLD.id, OLD.workspace_id, OLD.type, OLD.status) IS DISTINCT FROM (NEW.id, NEW.workspace_id, NEW.type, NEW.status))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON chat.dm_conversations FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON chat.workspaces FOR EACH ROW
    WHEN ((OLD.id, OLD.status, OLD.read_receipts_mode, OLD.read_receipts_reader_names)
        IS DISTINCT FROM (NEW.id, NEW.status, NEW.read_receipts_mode, NEW.read_receipts_reader_names))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_insert_delete AFTER INSERT OR DELETE ON chat.workspaces FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

CREATE TRIGGER access_mark_update AFTER UPDATE ON auth.users FOR EACH ROW
    WHEN ((OLD.id, OLD.status, OLD.deleted_at) IS DISTINCT FROM (NEW.id, NEW.status, NEW.deleted_at))
    EXECUTE FUNCTION chat.rotate_access_mark();
CREATE TRIGGER access_mark_delete AFTER DELETE ON auth.users FOR EACH ROW
    EXECUTE FUNCTION chat.rotate_access_mark();

-- grant-runtime.sql repeats this after its broad grant.
DO $$
BEGIN
    IF to_regrole('nchat_app') IS NOT NULL THEN
        REVOKE ALL ON chat.access_marks FROM nchat_app;
        GRANT SELECT ON chat.access_marks TO nchat_app;
    END IF;
END;
$$;

COMMIT;
