-- 000013_whats_new_seen.down.sql
-- Reverses the What's New marker (issue #1362). The column is the only
-- structure 000013 created and nothing depends on it; dropping it means the
-- next What's New edition shows again, once, to everyone.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth.users
    DROP CONSTRAINT IF EXISTS users_whats_new_seq_check,
    DROP COLUMN IF EXISTS whats_new_seq;

COMMIT;
