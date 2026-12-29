-- Records on the database whether unread by message_seq is open (issue #1221,
-- ADR-0006 D-8), as a comment on the column it reads. message-seq-unread.sh runs
-- it: before anything can load the capability, and after nothing has it loaded.
-- The seeding refuses to run while it says open, and the down of 000083 once it
-- says anything. Elsewhere, as the migration owner:
--
--   psql "$MIGRATIONS_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v state=open \
--     -v approval='#<issue>' -f scripts/db/mark-unread-seq.sql
--
-- A comment and not a table: only the owner can write it, the runtime grants do
-- not reach it, and a dump carries it. The lock is the one every seeding batch
-- holds, so none is running when "open" commits and none starts afterwards.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtextextended('chat.conversation_read_state.unread_seq', 0));
SELECT set_config('nchat.unread_state', :'state', true), set_config('nchat.unread_approval', :'approval', true);
DO $$
DECLARE
    state text := current_setting('nchat.unread_state');
    recorded text;
BEGIN
    IF state NOT IN ('open', 'closed') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'state must be open or closed';
    END IF;
    SELECT col_description(attrelid, attnum) INTO recorded FROM pg_attribute
    WHERE attrelid = 'chat.conversation_read_state'::regclass AND attname = 'unread_seq';
    -- Closing what was never opened leaves no record of an opening.
    IF state = 'closed' AND recorded IS NULL THEN
        RETURN;
    END IF;
    EXECUTE format('COMMENT ON COLUMN chat.conversation_read_state.unread_seq IS %L',
        format('unread by message_seq: %s since %s (%s)', state,
            to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), current_setting('nchat.unread_approval')));
END;
$$;
COMMIT;
