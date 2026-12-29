-- The database half of the gate of CHAT_MESSAGE_SEQ_UNREAD_ENABLED (issue
-- #1221, ADR-0006 D-8), and the measure of how far the two unread predicates
-- are apart. Read-only; counts only, never a user or a message.
--
--   psql "$MIGRATIONS_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/db/verify-unread-seq.sql
--
-- It prints the measures as a NOTICE and then fails unless the frontier may be
-- read. Closing the capability measures again, with nchat.unread_measure_only set
-- (PGOPTIONS): a divergence is then the answer and not a failure, so that failing
-- means that nothing was measured. "legacy-read above the frontier" is what
-- closing would hide from readers. A row without a frontier reads as nothing read.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL client_min_messages = notice;
DO $$
DECLARE
    target text;
    part record;
    unsequenced bigint;
    read_states bigint := 0;
    unseeded bigint := 0;
    hidden bigint := 0;
    reopened bigint := 0;
BEGIN
    PERFORM message_sequence_private.verify_runtime();
    IF message_sequence_private.activation_state() <> 'active' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequencing is not active';
    END IF;
    SELECT count(*) INTO unsequenced FROM chat.messages
    WHERE message_seq IS NULL AND status IN ('active', 'deleted');

    -- One range per read state and side, each bounded by what is unread there.
    FOREACH target IN ARRAY ARRAY['channel_id', 'dm_conversation_id'] LOOP
        EXECUTE format($query$
            SELECT count(*) AS read_states, count(*) FILTER (WHERE rs.unread_seq IS NULL) AS unseeded,
                COALESCE(sum(under.n), 0) AS hidden, COALESCE(sum(above.n), 0) AS reopened
            FROM chat.conversation_read_state rs
            CROSS JOIN LATERAL (
                SELECT count(*) AS n FROM chat.messages m
                WHERE m.workspace_id = rs.workspace_id AND m.%1$I = rs.%1$I
                  AND m.status = 'active' AND m.sender_id <> rs.user_id
                  AND m.created_at > rs.last_read_at
                  AND (rs.cursor_created_at IS NULL OR (m.created_at, m.id) > (rs.cursor_created_at, rs.cursor_message_id))
                  AND m.message_seq <= rs.unread_seq
            ) AS under
            CROSS JOIN LATERAL (
                SELECT count(*) AS n FROM chat.messages m
                WHERE m.workspace_id = rs.workspace_id AND m.%1$I = rs.%1$I
                  AND m.status = 'active' AND m.sender_id <> rs.user_id
                  AND m.message_seq > COALESCE(rs.unread_seq, '-9223372036854775808'::bigint)
                  AND (m.created_at <= rs.last_read_at
                    OR (m.created_at, m.id) <= (rs.cursor_created_at, rs.cursor_message_id))
            ) AS above
            WHERE rs.%1$I IS NOT NULL$query$, target) INTO part;
        read_states := read_states + part.read_states;
        unseeded := unseeded + part.unseeded;
        hidden := hidden + part.hidden;
        reopened := reopened + part.reopened;
    END LOOP;

    RAISE NOTICE 'read states: %, unseeded: %, unsequenced messages: %, legacy-unread under the frontier: %, legacy-read above the frontier: %',
        read_states, unseeded, unsequenced, hidden, reopened;
    IF current_setting('nchat.unread_measure_only', true) = 'on' THEN
        RETURN;
    ELSIF unsequenced > 0 THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message history is not completely sequenced';
    ELSIF unseeded > 0 THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'read states without an unread frontier; seed them once no older release writes';
    ELSIF hidden > 0 THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'the unread frontier would hide unread messages; seed again';
    END IF;
END;
$$;
COMMIT;
