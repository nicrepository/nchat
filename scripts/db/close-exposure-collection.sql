-- Stops read exposure collection at once, in every slot, without a restart (issue
-- #1364, E7). No receipt, cursor, unread count or policy is changed. It needs no
-- approval and can be repeated. Turn CHAT_MESSAGE_EXPOSURE_ENABLED off afterwards.
--
--   psql "$MIGRATIONS_DATABASE_URL" -v reason='<why>' -f scripts/db/close-exposure-collection.sql
--
-- After a restore or a repair use invalidate-exposure-contexts.sql instead: it
-- closes this too, and makes the next opening account for the recovery.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT chat.close_exposure_collection(:'reason') AS exposure_collection;
COMMIT;
