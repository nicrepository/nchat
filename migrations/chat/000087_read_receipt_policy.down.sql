-- Issue #1226: drop the read receipt policy and the access marks. The receipts
-- themselves (000086) are not touched.
--
-- It refuses while a workspace still allows receipts: exposures may be pending
-- under a context only the marks can refuse, and the choice would be lost. Turn
-- the policy off first. Going up again gives every workspace a new mark, so no
-- context issued before the down is ever valid again.
--
-- migrate.sh runs the lines between the markers by themselves first, so that a
-- refusal does not leave the migration marked dirty.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE chat.workspaces IN ACCESS EXCLUSIVE MODE;

-- @guard
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM chat.workspaces WHERE read_receipts_mode <> 'disabled') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'a workspace allows read receipts; 000087 does not go down';
    END IF;
END;
$$;
-- @end-guard

DROP TRIGGER access_mark_update ON chat.channel_members;
DROP TRIGGER access_mark_delete ON chat.channel_members;
DROP TRIGGER access_mark_update ON chat.dm_members;
DROP TRIGGER access_mark_delete ON chat.dm_members;
DROP TRIGGER access_mark_update ON chat.workspace_members;
DROP TRIGGER access_mark_delete ON chat.workspace_members;
DROP TRIGGER access_mark_update ON chat.channels;
DROP TRIGGER access_mark_delete ON chat.channels;
DROP TRIGGER access_mark_update ON chat.dm_conversations;
DROP TRIGGER access_mark_delete ON chat.dm_conversations;
DROP TRIGGER access_mark_update ON chat.workspaces;
DROP TRIGGER access_mark_insert_delete ON chat.workspaces;
DROP TRIGGER access_mark_update ON auth.users;
DROP TRIGGER access_mark_delete ON auth.users;
DROP FUNCTION chat.rotate_access_mark();
DROP TABLE chat.access_marks;
ALTER TABLE chat.workspaces
    DROP COLUMN read_receipts_reader_names,
    DROP COLUMN read_receipts_mode;

COMMIT;
