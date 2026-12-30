-- Issue #1364: drop the individual exposures. They are evidence nothing can
-- rebuild, so this refuses to run while there is any. Deleting them to get past
-- the refusal is not a maintenance procedure (chat-read-exposure-1364.md, 5.4).
--
-- It also stands before the downs of 000079 and 000078, which would take away the
-- numbers the bits refer to: migrate.sh goes down from the newest migration.
--
-- migrate.sh runs the lines between the markers by themselves first, so that a
-- refusal does not leave the migration marked dirty.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE chat.message_exposure IN ACCESS EXCLUSIVE MODE;

-- @guard
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM chat.message_exposure) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message_exposure holds receipts; 000086 does not go down';
    END IF;
END;
$$;
-- @end-guard

DROP TABLE chat.message_exposure;
DROP FUNCTION chat.message_exposure_minutes_match(bit, integer[]);

COMMIT;
