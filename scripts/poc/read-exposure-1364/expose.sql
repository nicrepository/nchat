-- The proposed write, channel flavour. Prepared once per session.
-- $1 workspace, $2 reader, $3 channel, $4 message ids. :authorized is the CTE
-- markReadQuery uses today (readTargets), extracted from the Go source by run.sh.
\set authorized `cat /out/authorized_channel.sql`
PREPARE expose(uuid, uuid, uuid, uuid[]) AS
WITH authorized AS (:authorized), seen AS (
    SELECT DISTINCT m.message_seq AS seq
    FROM chat.messages m JOIN authorized a ON a.workspace_id = m.workspace_id AND a.id = m.channel_id
    WHERE m.id = ANY ($4) AND m.message_seq IS NOT NULL
      AND m.status = 'active' AND m.kind = 'user' AND m.sender_id <> $2
), blocks AS (
    SELECT seq >> 8 AS block, bit_or(set_bit(repeat('0', 256)::bit(256), (seq & 255)::int, 1)) AS bits
    FROM seen GROUP BY 1
), stored AS (
    INSERT INTO poc.exposure AS e (workspace_id, channel_id, block, user_id, bits, exposed_min)
    SELECT $1, $3, b.block, $2, b.bits,
           (SELECT array_agg(CASE get_bit(b.bits, i) WHEN 1 THEN (extract(epoch FROM clock_timestamp()) / 60)::int END ORDER BY i)
            FROM generate_series(0, 255) i)
    FROM blocks b ORDER BY b.block           -- one lock order, so two tabs cannot deadlock
    ON CONFLICT (channel_id, block, user_id) WHERE channel_id IS NOT NULL DO UPDATE
    SET bits = e.bits | EXCLUDED.bits,
        exposed_min = (SELECT array_agg(LEAST(o, n) ORDER BY i)
                       FROM unnest(e.exposed_min, EXCLUDED.exposed_min) WITH ORDINALITY u(o, n, i))
    WHERE (e.bits | EXCLUDED.bits) <> e.bits  -- a repeat changes nothing
    RETURNING 1
), ranges AS (                               -- R1, for comparison
    INSERT INTO chat.conversation_read_state AS rs (user_id, workspace_id, channel_id, last_read_at, exposed)
    SELECT $2, $1, $3, 'epoch', range_agg(int8range(seq, seq + 1)) FROM seen HAVING count(*) > 0
    ON CONFLICT (user_id, channel_id) WHERE channel_id IS NOT NULL DO UPDATE
    SET exposed = COALESCE(rs.exposed, '{}') + EXCLUDED.exposed
    WHERE NOT COALESCE(rs.exposed, '{}') @> EXCLUDED.exposed
    RETURNING 1
)
SELECT EXISTS (SELECT 1 FROM authorized) AS allowed, (SELECT count(*) FROM stored) AS blocks_changed,
       (SELECT count(*) FROM ranges) AS ranges_changed;