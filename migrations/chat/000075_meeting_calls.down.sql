-- 000075_meeting_calls.down.sql
-- Restores the #546 target check. Meeting calls cannot satisfy it, so they go
-- first (their leases cascade); a down migration only runs once no slot writes
-- them.

BEGIN;

DELETE FROM chat.calls WHERE target_type = 'meeting';

DROP INDEX IF EXISTS chat.calls_one_active_meeting_idx;

ALTER TABLE chat.calls DROP CONSTRAINT calls_target_check;

ALTER TABLE chat.calls
    ADD CONSTRAINT calls_target_check CHECK (
        (target_type = 'user' AND callee_id IS NOT NULL AND target_id = callee_id AND caller_id <> callee_id)
        OR
        (target_type IN ('channel', 'dm') AND callee_id IS NULL)
    );

COMMIT;
