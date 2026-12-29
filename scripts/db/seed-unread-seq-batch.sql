-- One page of seed-unread-seq.sh (issue #1221, ADR-0006 D-8), in one transaction.
-- What comes before the marker locks the page and keeps its keys; the statement
-- after it reads those rows and no others, so its snapshot holds the last
-- committed read or mark-as-unread of every row it writes. A row inserted in
-- between is left to the next run, and the gate finds it.
--
-- Refused while the capability is open: recorded as open on this database
-- (mark-unread-seq.sql, which takes the same lock), or loaded by a chat-service
-- still connected to it, as during a rollout or after a manual change.
--
-- candidate = min(message_seq of what the legacy predicate calls unread) - 1, or
-- the conversation's greatest sequence when nothing is unread (0 when it has no
-- sequenced message). read_seq is never consulted: it may be ahead of what is
-- unread. A frontier that already exists is only ever lowered. A row with an
-- unread message that has no sequence is left alone and counted as blocked.
SELECT pg_advisory_xact_lock(hashtextextended('chat.conversation_read_state.unread_seq', 0));
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_attribute
               WHERE attrelid = 'chat.conversation_read_state'::regclass AND attname = 'unread_seq'
                 AND col_description(attrelid, attnum) LIKE 'unread by message_seq: open %') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'unread by message_seq is open on this database; close it before seeding';
    ELSIF EXISTS (SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND application_name = 'chat-service unread=message_seq') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'a chat-service that reads unread by message_seq is still connected; seed once it is gone';
    END IF;
END;
$$;
SELECT set_config('nchat.unread_seed_page', COALESCE(json_agg(locked), '[]')::text, true) FROM (
    SELECT user_id, :"target" AS target_id FROM chat.conversation_read_state
    WHERE :"target" IS NOT NULL AND (user_id, :"target") > (:'after_user'::uuid, :'after_target'::uuid)
    ORDER BY user_id, :"target" LIMIT :'batch_size'::integer FOR UPDATE
) AS locked;
-- @seed
WITH page AS (
    SELECT rs.user_id, rs.:"target" AS target_id, rs.unread_seq,
        CASE WHEN unread.unsequenced THEN NULL
             ELSE COALESCE(unread.first_seq - 1, newest.seq, 0) END AS candidate
    FROM jsonb_to_recordset(current_setting('nchat.unread_seed_page')::jsonb) AS locked(user_id uuid, target_id uuid)
    JOIN chat.conversation_read_state rs ON rs.user_id = locked.user_id AND rs.:"target" = locked.target_id
    CROSS JOIN LATERAL (
        -- "+ 0" keeps min() on the unread range instead of walking the sequence
        -- index up through the whole history.
        SELECT min(m.message_seq + 0) AS first_seq, bool_or(m.message_seq IS NULL) AS unsequenced
        FROM chat.messages m
        WHERE m.workspace_id = rs.workspace_id AND m.:"target" = rs.:"target"
          AND m.status = 'active' AND m.sender_id <> rs.user_id
          AND m.created_at > rs.last_read_at
          AND (rs.cursor_created_at IS NULL OR (m.created_at, m.id) > (rs.cursor_created_at, rs.cursor_message_id))
    ) AS unread
    CROSS JOIN LATERAL (
        SELECT max(m.message_seq) AS seq FROM chat.messages m
        WHERE m.workspace_id = rs.workspace_id AND m.:"target" = rs.:"target" AND m.message_seq IS NOT NULL
    ) AS newest
), seeded AS (
    UPDATE chat.conversation_read_state AS rs
    SET unread_seq = LEAST(rs.unread_seq, page.candidate)
    FROM page
    WHERE rs.user_id = page.user_id AND rs.:"target" = page.target_id
      AND page.candidate IS NOT NULL AND (rs.unread_seq IS NULL OR rs.unread_seq > page.candidate)
    RETURNING 1
)
SELECT COALESCE((SELECT user_id::text || ' ' || target_id::text FROM page ORDER BY user_id DESC, target_id DESC LIMIT 1), '') AS last_row,
    (SELECT count(*) FROM page)::integer AS rows_read,
    (SELECT count(*) FROM seeded)::integer AS rows_seeded,
    (SELECT count(*) FROM page WHERE candidate IS NULL)::integer AS rows_blocked;
