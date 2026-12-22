-- Dropping the shadow claim leaves the legacy claims exactly as they were: no
-- release reads read_seq yet, so unread and read_through do not change.
--
-- Allowed only while no slot runs a release that writes read_seq (#1217+),
-- which names these columns, and while nothing consumes them (#1218, #1221,
-- #1224). After that it is a contract operation needing its own review. A later
-- re-up starts every claim at NULL again: nothing reconstructs it.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE chat.conversation_read_state
    DROP CONSTRAINT IF EXISTS conversation_read_state_seq_pair_check,
    DROP COLUMN IF EXISTS read_seq_advanced_at,
    DROP COLUMN IF EXISTS read_seq;
COMMIT;
