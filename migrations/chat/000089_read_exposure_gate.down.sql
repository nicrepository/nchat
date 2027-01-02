-- Issue #1364, E7: drop the collection gate, who was informed and the guard of the
-- policy. No exposure, policy or access mark is touched.
--
-- It refuses while the gate is open. Without the gate, a release from before it
-- collects with CHAT_MESSAGE_EXPOSURE_ENABLED alone, so that must be off everywhere
-- first, which the database cannot check. Going up again starts closed and with
-- nobody informed: the notices are still in the audit trail and have to be recorded
-- again.
--
-- migrate.sh runs the lines between the markers by themselves first, so that a
-- refusal does not leave the migration marked dirty.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE chat.exposure_gate IN ACCESS EXCLUSIVE MODE;

-- @guard
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM chat.exposure_gate WHERE is_open) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'read exposures are being collected; 000089 does not go down';
    END IF;
END;
$$;
-- @end-guard

DROP TRIGGER message_exposure_collection_gate ON chat.message_exposure;
DROP TRIGGER read_receipt_policy_guard_update ON chat.workspaces;
DROP TRIGGER read_receipt_policy_guard_insert ON chat.workspaces;
DROP FUNCTION chat.open_exposure_collection(text, text, text);
DROP FUNCTION chat.close_exposure_collection(text, boolean);
DROP FUNCTION chat.exposure_gate_problems(boolean);
DROP FUNCTION chat.exposure_controls();
DROP FUNCTION chat.read_receipt_policy_guard();
DROP FUNCTION chat.message_exposure_collection_gate();
DROP FUNCTION chat.reader_was_informed(uuid, uuid);
DROP FUNCTION chat.exposure_collection_open();
DROP FUNCTION chat.read_receipt_notice_covers(uuid, text, boolean);
DROP FUNCTION chat.read_receipt_scope_covers(text, boolean, text, boolean);
DROP TABLE chat.read_receipt_informed;
DROP TABLE chat.exposure_gate;

COMMIT;
