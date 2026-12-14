-- Issue #1060: a scheduled meeting's call is a resource call whose target is
-- the meeting.
--
-- Scheduling creates no call and no room. The first admission inside the
-- meeting's join window inserts the chat.calls row; the last participant
-- leaving (or every lease lapsing) ends it. chat-service authorizes every
-- admission and lease renewal through the meeting's own rules, and
-- media-service issues a token only for an active meeting call that is not
-- over and a live lease.
--
-- nchat:blue-green contract-phase calls_target_check is replaced by a strictly wider check in the same transaction: every row the previous release writes (user, channel, dm) still satisfies it, and only a slot with CHAT_MEETING_CALLS_ENABLED writes the new 'meeting' target.
--
-- A meeting has at most one active call, as a channel or group does. The new
-- partial index covers only 'meeting' rows, so the existing channel/dm index
-- and every query using it are untouched.
BEGIN;

ALTER TABLE chat.calls DROP CONSTRAINT calls_target_check;

ALTER TABLE chat.calls
    ADD CONSTRAINT calls_target_check CHECK (
        (target_type = 'user' AND callee_id IS NOT NULL AND target_id = callee_id AND caller_id <> callee_id)
        OR
        (target_type IN ('channel', 'dm', 'meeting') AND callee_id IS NULL)
    );

CREATE UNIQUE INDEX calls_one_active_meeting_idx
    ON chat.calls (workspace_id, target_id)
    WHERE target_type = 'meeting' AND status = 'active';

COMMIT;
