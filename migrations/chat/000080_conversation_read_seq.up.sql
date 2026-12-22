-- Issue #1217 (epic #687, ADR-0006): a read claim in message_seq order, kept in
-- shadow beside the two claims of migrations 000034 and 000069.
--
-- read_seq is the greatest message_seq a cumulative read (POST …/read, named
-- message or mark-all) has accepted for this user and conversation: the
-- authorized, visible message's own sequence, never a client value, never
-- copied from the legacy columns and never written by a migration or script.
-- read_seq_advanced_at is the database instant of its last strict advance.
-- Neither proves that a given message was seen, and the instant is not a read
-- receipt time: a cumulative claim covers messages the reader may never have
-- had on screen (mark-all, gaps in the viewport).
--
-- Shadow: nothing reads these columns yet. Unread, read_through and the API keep
-- the legacy claims; moving unread to message_seq (D-8) belongs to #1221.
-- read_seq can be incomplete: writes by older releases, history not yet
-- backfilled (message_seq IS NULL) and conversations with only unnumbered
-- history leave it behind what the legacy claims cover.
--
-- Blue/Green: additive only; no existing column changes meaning. An older
-- release never names these columns, so its rows keep the pair NULL.
--
-- Rollback order: once a release that writes read_seq (#1217+) is deployed,
-- every slot must run an older release before this down runs, and this down
-- must run before the downs of 000079/000078
-- (docs/runbooks/production-blue-green-deployment.md, message sequence).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.conversation_read_state
    ADD COLUMN read_seq BIGINT,
    ADD COLUMN read_seq_advanced_at TIMESTAMPTZ,
    ADD CONSTRAINT conversation_read_state_seq_pair_check
        CHECK ((read_seq IS NULL) = (read_seq_advanced_at IS NULL));

COMMIT;
