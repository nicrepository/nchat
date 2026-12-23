-- 000013_whats_new_seen.up.sql
-- What's New (issue #1362): the newest What's New edition each person has been
-- shown, so the in-app announcement appears once per release for a person, not
-- once per device.
--
-- One integer on the user row, not a table: the only question ever asked is
-- "is this edition newer than the last one shown", and the claim that answers
-- it is a single guarded UPDATE (whats_new_seq < $edition) — the row lock makes
-- two devices racing for the same edition see exactly one winner.
--
-- NOT NULL DEFAULT 0 is a metadata-only change; the CHECK validates the existing
-- rows, a scan of auth.users bounded by its size (people, not messages).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth.users
    ADD COLUMN whats_new_seq integer NOT NULL DEFAULT 0,
    ADD CONSTRAINT users_whats_new_seq_check CHECK (whats_new_seq >= 0);

COMMIT;
