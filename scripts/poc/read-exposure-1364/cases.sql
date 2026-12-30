-- Counterexamples of issue #1364, against the real migrations and the real
-- markReadQuery / markUnreadQuery. Every line must say PASS.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\i /poc/expose.sql
\set read `cat /out/read_channel.sql`
\set unread `cat /out/unread_channel.sql`
PREPARE mark_read(uuid, uuid, uuid, uuid, bigint, boolean) AS :read;
PREPARE mark_unread(uuid, uuid, uuid, uuid, boolean) AS :unread;

SELECT gen_random_uuid() AS ws, gen_random_uuid() AS ws2, gen_random_uuid() AS ch, gen_random_uuid() AS ch2,
       gen_random_uuid() AS chx, gen_random_uuid() AS author, gen_random_uuid() AS reader, gen_random_uuid() AS other \gset
BEGIN; -- a workspace and its general channel are checked together, at commit
INSERT INTO chat.workspaces (id, slug, name) VALUES (:'ws', 'a' || left(:'ws', 8), 'a'), (:'ws2', 'b' || left(:'ws2', 8), 'b');
INSERT INTO chat.channels (workspace_id, slug, display_name, type, is_general)
    VALUES (:'ws', 'geral', 'geral', 'public', true), (:'ws2', 'geral', 'geral', 'public', true);
COMMIT;
INSERT INTO chat.workspace_members (workspace_id, user_id) SELECT :'ws', u FROM unnest(ARRAY[:'author', :'reader', :'other']::uuid[]) u;
INSERT INTO chat.workspace_members (workspace_id, user_id) VALUES (:'ws2', :'author');
INSERT INTO chat.channels (id, workspace_id, slug, display_name, type) VALUES
    (:'ch', :'ws', 'priv', 'priv', 'private'), (:'ch2', :'ws', 'priv2', 'priv2', 'private'), (:'chx', :'ws2', 'x', 'x', 'private');
INSERT INTO chat.channel_members (channel_id, user_id)
    SELECT :'ch', u FROM unnest(ARRAY[:'author', :'reader', :'other']::uuid[]) u
    UNION ALL VALUES (:'ch2'::uuid, :'author'::uuid), (:'chx'::uuid, :'author'::uuid);
-- 600 messages: the reader wrote every tenth one. The real trigger numbers them.
INSERT INTO chat.messages (workspace_id, channel_id, sender_id, body_text, created_at)
    SELECT :'ws', :'ch', CASE WHEN i % 10 = 5 THEN :'reader' ELSE :'author' END::uuid, i::text, now() - interval '1 day' + i * interval '1 second'
    FROM generate_series(1, 600) g(i) ORDER BY g.i; -- not i: that is also the name of i::text
INSERT INTO chat.messages (workspace_id, channel_id, sender_id, body_text) VALUES (:'ws', :'ch2', :'author', 'x'), (:'ws2', :'chx', :'author', 'x');

CREATE FUNCTION poc.ids(c uuid, VARIADIC seqs int8range[]) RETURNS uuid[] LANGUAGE sql AS
    $$ SELECT array_agg(id) FROM chat.messages WHERE channel_id = c AND message_seq <@ ANY (seqs) $$;
-- What each representation says was exposed.
CREATE FUNCTION poc.r1(c uuid, u uuid) RETURNS bigint[] LANGUAGE sql AS $$
    SELECT array_agg(s ORDER BY s) FROM chat.conversation_read_state, unnest(exposed) r, generate_series(lower(r), upper(r) - 1) s
    WHERE channel_id = c AND user_id = u $$;
CREATE FUNCTION poc.r2(c uuid, u uuid) RETURNS bigint[] LANGUAGE sql AS $$
    SELECT array_agg((block << 8) + i ORDER BY block, i) FROM poc.exposure, generate_series(0, 255) i
    WHERE channel_id = c AND user_id = u AND get_bit(bits, i) = 1 $$;
CREATE FUNCTION poc.both(c uuid, u uuid, want bigint[]) RETURNS boolean LANGUAGE sql AS
    $$ SELECT poc.r1(c, u) IS NOT DISTINCT FROM want AND poc.r2(c, u) IS NOT DISTINCT FROM want $$;
CREATE FUNCTION poc.foreign_seqs(VARIADIC r int8range[]) RETURNS bigint[] LANGUAGE sql AS
    $$ SELECT array_agg(s ORDER BY s) FROM generate_series(1::bigint, 600) s WHERE s <@ ANY (r) AND s % 10 <> 5 $$;
-- The future #1224 count: author excluded, removed messages answer nothing.
CREATE FUNCTION poc.counts(c uuid, ids uuid[]) RETURNS TABLE (seq bigint, n bigint) LANGUAGE sql AS $$
    SELECT m.message_seq, count(e.user_id) FROM chat.messages m
    LEFT JOIN poc.exposure e ON e.channel_id = c AND e.block = m.message_seq >> 8
         AND get_bit(e.bits, (m.message_seq & 255)::int) = 1 AND e.user_id <> m.sender_id
    WHERE m.id = ANY (ids) AND m.channel_id = c AND m.status = 'active' GROUP BY 1 $$;

EXECUTE mark_read(:'ws', :'reader', :'ch', NULL, NULL, false) \gset mr_
SELECT poc.ok('mark-all moves read_seq to the tail and creates no exposure',
    (SELECT read_seq = 600 FROM chat.conversation_read_state WHERE user_id = :'reader' AND channel_id = :'ch') AND poc.both(:'ch', :'reader', NULL));

EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[1,40]', '[98,100]')) \gset x_
SELECT poc.ok('1-40 and 98-100 exposed, 41-97 not credited, own messages not stored',
    poc.both(:'ch', :'reader', poc.foreign_seqs('[1,40]', '[98,100]')));
SELECT poc.ok('exposure below the cumulative cursor is recorded and does not move it',
    (SELECT read_seq = 600 FROM chat.conversation_read_state WHERE user_id = :'reader' AND channel_id = :'ch'));

SELECT md5(string_agg(e::text, '' ORDER BY block)) AS before, max(xmin::text) AS xmin FROM poc.exposure e \gset
EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[1,40]') || poc.ids(:'ch', '[1,40]')) \gset x_
SELECT poc.ok('duplicate ids and a repeated request write no row', :x_blocks_changed = 0 AND :x_ranges_changed = 0
    AND (SELECT md5(string_agg(e::text, '' ORDER BY block)) = :'before' AND max(xmin::text) = :'xmin' FROM poc.exposure e));

SELECT id AS seq20 FROM chat.messages WHERE channel_id = :'ch' AND message_seq = 20 \gset
EXECUTE mark_unread(:'ws', :'reader', :'ch', :'seq20', false) \gset mu_
SELECT poc.ok('mark-unread raises unread_epoch and keeps every exposure',
    (SELECT unread_epoch = 1 FROM chat.conversation_read_state WHERE user_id = :'reader' AND channel_id = :'ch')
    AND poc.both(:'ch', :'reader', poc.foreign_seqs('[1,40]', '[98,100]')));

DELETE FROM chat.channel_members WHERE channel_id = :'ch' AND user_id = :'reader';
EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[41,60]')) \gset x_
SELECT poc.ok('without access nothing is written and the answer is "not found"', NOT :'x_allowed'::boolean AND :x_blocks_changed = 0);
SELECT poc.ok('after leaving, the historical receipt still counts',
    (SELECT n = 1 FROM poc.counts(:'ch', poc.ids(:'ch', '[7,7]'))));
INSERT INTO chat.channel_members (channel_id, user_id) VALUES (:'ch', :'reader');
EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[590,600]')) \gset x_
SELECT poc.ok('rejoining keeps period 1, credits what was seen since and nothing of the absence',
    poc.both(:'ch', :'reader', poc.foreign_seqs('[1,40]', '[98,100]', '[590,600]')));
EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[50,52]')) \gset x_
SELECT poc.ok('a message of the absence counts once it is really seen',
    poc.both(:'ch', :'reader', poc.foreign_seqs('[1,40]', '[50,52]', '[98,100]', '[590,600]')));

UPDATE chat.workspace_members SET status = 'suspended' WHERE workspace_id = :'ws' AND user_id = :'reader';
EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch', '[60,62]')) \gset x_
SELECT poc.ok('a suspended member cannot record and keeps what was recorded', NOT :'x_allowed'::boolean
    AND (SELECT n = 1 FROM poc.counts(:'ch', poc.ids(:'ch', '[7,7]'))));
UPDATE chat.workspace_members SET status = 'active' WHERE workspace_id = :'ws' AND user_id = :'reader';

EXECUTE expose(:'ws', :'reader', :'ch', poc.ids(:'ch2', '[1,1]') || poc.ids(:'chx', '[1,1]') || gen_random_uuid()) \gset x_
SELECT poc.ok('ids of another channel, another workspace or nobody are ignored alike', :'x_allowed'::boolean AND :x_blocks_changed = 0);
EXECUTE expose(:'ws', :'reader', :'ch2', poc.ids(:'ch2', '[1,1]')) \gset x_
SELECT poc.ok('a channel of the workspace the reader is not in is refused', NOT :'x_allowed'::boolean);
EXECUTE expose(:'ws2', :'reader', :'chx', poc.ids(:'chx', '[1,1]')) \gset x_
SELECT poc.ok('another workspace is refused', NOT :'x_allowed'::boolean);

EXECUTE expose(:'ws', :'author', :'ch', poc.ids(:'ch', '[1,40]')) \gset x_
EXECUTE expose(:'ws', :'other', :'ch', poc.ids(:'ch', '[5,7]')) \gset x_
SELECT poc.ok('the author never counts: seq 5 is the reader''s, seq 7 the author''s',
    (SELECT array_agg(n ORDER BY seq) = '{2,2}' FROM poc.counts(:'ch', poc.ids(:'ch', '[5,5]', '[7,7]'))));
UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE channel_id = :'ch' AND message_seq = 7;
SELECT poc.ok('a removed message answers no count and its neighbours keep theirs',
    (SELECT array_agg(seq) = '{6}' AND min(n) = 2 FROM poc.counts(:'ch', poc.ids(:'ch', '[6,7]'))));
EXECUTE expose(:'ws', :'other', :'ch', poc.ids(:'ch', '[7,8]')) \gset x_

-- Commit order against created_at: "late" is older than "first" and numbered after it.
INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at)
    VALUES (gen_random_uuid(), :'ws', :'ch', :'author', 'first', now() + interval '1 hour') RETURNING message_seq AS first \gset
INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at)
    VALUES (gen_random_uuid(), :'ws', :'ch', :'author', 'late', now()) RETURNING message_seq AS late, id AS late_id \gset
EXECUTE expose(:'ws', :'other', :'ch', ARRAY[:'late_id']::uuid[]) \gset x_
SELECT poc.ok('created_at order opposite to message_seq: only the message seen is credited', :late > :first
    AND (SELECT array_agg(n ORDER BY seq) = '{0,1}' FROM poc.counts(:'ch', poc.ids(:'ch', int8range(:first, :late, '[]')))));

SELECT poc.ok('exposure never touched acknowledgements', (SELECT count(*) = 0 FROM chat.message_acknowledgements));
SELECT poc.ok('negative history: block and bit round-trip through zero',
    (SELECT bool_and((s >> 8 << 8) + (s & 255) = s AND (s & 255) BETWEEN 0 AND 255) FROM generate_series(-1000::bigint, 1000) s));
SELECT poc.ok('exposure minute is set exactly where a bit is',
    (SELECT bool_and((exposed_min[i + 1] IS NOT NULL) = (get_bit(bits, i) = 1)) FROM poc.exposure, generate_series(0, 255) i));

-- Input of the concurrency case (union.pgbench, checked by run.sh).
CREATE TABLE poc.race AS SELECT :'ws'::uuid ws, :'ch'::uuid ch, :'other'::uuid reader;
DELETE FROM poc.exposure WHERE user_id = :'other';
UPDATE chat.conversation_read_state SET exposed = NULL WHERE user_id = :'other';