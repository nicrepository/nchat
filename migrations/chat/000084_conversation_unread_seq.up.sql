-- Issue #1221 (epic #687, ADR-0006 D-8): the unread frontier in message_seq
-- order, on the same row as the claims it will replace for the unread predicate.
--
-- unread_seq means: no message of this conversation with message_seq at or below
-- it is unread for this user. It is a frontier and not a cumulative cursor: a
-- manual mark-as-unread moves it back, under the same unread_epoch that guards
-- the legacy claims, while read_seq (000080) never moves back. NULL means the
-- frontier was never established, and reads as "nothing here is read".
--
-- chat-service writes it from the release that ships this migration, and reads
-- it only with CHAT_MESSAGE_SEQ_UNREAD_ENABLED, which is off by default. Rows
-- from before are seeded by scripts/db/seed-unread-seq.sh, never by a migration.
--
-- Blue/Green: additive, metadata only. An older release never names the column:
-- its reads leave the frontier behind (messages reappear, none is hidden), but
-- its mark-as-unread does not lower it, which is why seeding and the gate run
-- after the last older writer is gone.
--
-- Rollback order: every slot on a release older than #1221 before the down runs
-- (docs/runbooks/production-blue-green-deployment.md).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.conversation_read_state ADD COLUMN unread_seq BIGINT;

COMMIT;
