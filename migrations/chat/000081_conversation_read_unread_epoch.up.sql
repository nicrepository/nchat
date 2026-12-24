-- Issue #1316: add unread_epoch to guard manual "mark as unread" rewinds
-- against in-flight cumulative read writes.
--
-- Exception to migration 000069's "only ever moves forward" invariant:
-- POST /api/chat/{channels|dm}/{id}/unread intentionally rewinds
-- cursor_created_at/cursor_message_id to the message immediately preceding the
-- chosen message (or NULL for the first message) and lowers last_read_at to
-- one microsecond below that preceding message (or the chosen message when first). A previous release that reads only last_read_at
-- sees the conversation as unread from at least that message — the safe
-- direction (never hiding unread messages).
--
-- unread_epoch increments on every manual mark-as-unread. POST .../read accepts
-- an optional unread_epoch; a stale read carrying an older epoch cannot undo a
-- newer rewind under ON CONFLICT DO UPDATE.
--
-- Blue/Green: additive only (metadata-only NOT NULL DEFAULT 0 on PG 11+).
-- An older release never names unread_epoch, so its rows keep the existing
-- value and continue to work against the lowered last_read_at.
--
-- Rollback order: move every slot to a release older than #1316 before running
-- the down migration (docs/runbooks/production-blue-green-deployment.md).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.conversation_read_state
    ADD COLUMN unread_epoch BIGINT NOT NULL DEFAULT 0
    CONSTRAINT conversation_read_state_unread_epoch_nonneg CHECK (unread_epoch >= 0);

COMMIT;
