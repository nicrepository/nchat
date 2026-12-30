-- Synthetic data for bench.sh. R1 = int8multirange on the read state row,
-- R2 = bitmap blocks. 500 readers per conversation; reader number u of
-- conversation c is md5('u' || u), conversation "N ranges" is md5('c' || N).
\set ON_ERROR_STOP on
SELECT setseed(0.1364);
CREATE SCHEMA b;
CREATE FUNCTION b.id(t text) RETURNS uuid LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT md5(t)::uuid $$;
CREATE FUNCTION b.ranges(seqs bigint[]) RETURNS int8multirange LANGUAGE sql AS
    $$ SELECT range_agg(int8range(s, s + 1)) FROM unnest(seqs) s $$;
-- N isolated messages (2, 4 .. 2N); N = 1 is one run of 2000.
CREATE FUNCTION b.seen(n int) RETURNS bigint[] LANGUAGE sql AS $$
    SELECT CASE WHEN n = 1 THEN (SELECT array_agg(s) FROM generate_series(1::bigint, 2000) s)
                ELSE (SELECT array_agg(2 * s) FROM generate_series(1::bigint, n) s) END $$;

CREATE TABLE b.r1 (LIKE chat.conversation_read_state INCLUDING DEFAULTS);
CREATE TABLE b.r2 (workspace_id uuid NOT NULL, channel_id uuid, dm_conversation_id uuid, block bigint NOT NULL,
                   user_id uuid NOT NULL, bits bit(256) NOT NULL, exposed_min int[]) WITH (fillfactor = 85);
CREATE TABLE b.r2k (workspace_id uuid NOT NULL, channel_id uuid, dm_conversation_id uuid, block bigint NOT NULL,
                    user_id uuid NOT NULL, bits bit(1024) NOT NULL) WITH (fillfactor = 85);

CREATE TABLE b.shape AS SELECT n, b.seen(n) AS seqs FROM unnest(ARRAY[1, 100, 1000, 10000]) n;
INSERT INTO b.r1 (user_id, workspace_id, channel_id, last_read_at, cursor_created_at, cursor_message_id, read_seq, read_seq_advanced_at, unread_seq, exposed)
    SELECT b.id('u' || u), b.id('w'), b.id('c' || n), now(), now(), b.id('m'), 1, now(), 1, b.ranges(seqs)
    FROM b.shape, generate_series(1, 500) u;
INSERT INTO b.r2 SELECT b.id('w'), b.id('c' || n), NULL, block, b.id('u' || u), bits, NULL
    FROM b.shape, LATERAL (SELECT s >> 8 AS block, bit_or(set_bit(repeat('0', 256)::bit(256), (s & 255)::int, 1)) bits
                           FROM unnest(seqs) s GROUP BY 1) x, generate_series(1, 500) u;
INSERT INTO b.r2k SELECT b.id('w'), b.id('c' || n), NULL, block, b.id('u' || u), bits
    FROM b.shape, LATERAL (SELECT s >> 10 AS block, bit_or(set_bit(repeat('0', 1024)::bit(1024), (s & 1023)::int, 1)) bits
                           FROM unnest(seqs) s GROUP BY 1) x, generate_series(1, 500) u;
-- Everybody else: 100 conversations of 500 readers with 20 ranges each.
INSERT INTO b.r1 (user_id, workspace_id, channel_id, last_read_at, exposed)
    SELECT b.id('u' || u), b.id('w'), b.id('n' || c), now(), b.ranges(b.seen(20)) FROM generate_series(1, 100) c, generate_series(1, 500) u;
INSERT INTO b.r2 SELECT b.id('w'), b.id('n' || c), NULL, k, b.id('u' || u), repeat('01', 128)::bit(256), NULL
    FROM generate_series(1, 100) c, generate_series(1, 500) u, generate_series(0, 1) k;
INSERT INTO b.r2k SELECT b.id('w'), b.id('n' || c), NULL, k, b.id('u' || u), repeat('01', 512)::bit(1024)
    FROM generate_series(1, 100) c, generate_series(1, 500) u, generate_series(0, 1) k;
CREATE UNIQUE INDEX r1_user ON b.r1 (user_id, channel_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX r2_channel ON b.r2 (channel_id, block, user_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX r2k_channel ON b.r2k (channel_id, block, user_id) WHERE channel_id IS NOT NULL;
CREATE TABLE b.r1g (LIKE b.r1);  INSERT INTO b.r1g SELECT * FROM b.r1;
CREATE UNIQUE INDEX r1g_user ON b.r1g (user_id, channel_id) WHERE channel_id IS NOT NULL;
CREATE INDEX r1g_gist ON b.r1g USING gist (channel_id, exposed);
CREATE TABLE b.r1c (LIKE b.r1);  INSERT INTO b.r1c SELECT * FROM b.r1;
CREATE UNIQUE INDEX r1c_user ON b.r1c (user_id, channel_id) WHERE channel_id IS NOT NULL;
CREATE INDEX r1c_channel ON b.r1c (channel_id);
CREATE TABLE b.r2t (LIKE b.r2) WITH (fillfactor = 85);
INSERT INTO b.r2t SELECT workspace_id, channel_id, dm_conversation_id, block, user_id, bits,
    (SELECT array_agg(CASE get_bit(bits, i) WHEN 1 THEN 29000000 + (block * 256 + i)::int END ORDER BY i) FROM generate_series(0, 255) i)
    FROM b.r2 WHERE channel_id IN (SELECT b.id('c' || n) FROM b.shape);
CREATE UNIQUE INDEX r2t_channel ON b.r2t (channel_id, block, user_id) WHERE channel_id IS NOT NULL;
VACUUM (ANALYZE) b.r1, b.r1g, b.r1c, b.r2, b.r2k, b.r2t;