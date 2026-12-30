#!/bin/sh
# Issue #1364 measurements, run by run.sh inside the disposable container.
# synchronous_commit and jit are off: disk flush and JIT noise are not what is compared.
set -eu
export PGUSER=postgres PGDATABASE=nchat PGOPTIONS='-c synchronous_commit=off -c jit=off -c client_min_messages=warning'
q() { psql -qXAt -F ' | ' -v ON_ERROR_STOP=1 "$@"; }
t() { printf '\n== %s\n' "$1"; }
w=/tmp/b; mkdir -p $w
q -f /poc/bench.sql

t "1. value and row size, bytes (500 readers): ranges | R1 raw | R1 stored | R2 blocks/reader | R2 bits/reader | R2 row | R2 row with minutes"
q -c "SELECT s.n, (SELECT pg_column_size(b.ranges(s.seqs))),
  (SELECT avg(pg_column_size(exposed))::int FROM b.r1 WHERE channel_id = b.id('c' || n)),
  (SELECT count(*) / 500 FROM b.r2 WHERE channel_id = b.id('c' || n)),
  (SELECT sum(pg_column_size(bits)) / 500 FROM b.r2 WHERE channel_id = b.id('c' || n)),
  (SELECT avg(pg_column_size(r))::int FROM b.r2 r WHERE channel_id = b.id('c' || n)),
  (SELECT avg(pg_column_size(r))::int FROM b.r2t r WHERE channel_id = b.id('c' || n))
  FROM b.shape s ORDER BY 1"

t "2. how a real conversation fragments, 10000 messages all seen: own share | R1 ranges | R1 bytes | ranges if own messages were neutral | R2 blocks | R2 bytes"
for own in 0 0.02 0.10 0.50; do q -c "WITH z AS MATERIALIZED (SELECT setseed(0.5)), m AS MATERIALIZED (SELECT s, random() < $own AS own FROM z, generate_series(1::bigint, 10000) s),
  v AS (SELECT range_agg(int8range(s, s + 1)) r FROM m WHERE NOT own)
  SELECT $own, (SELECT count(*) FROM unnest(r)), pg_column_size(r), 1, 10000 / 256 + 1, (10000 / 256 + 1) * 40 FROM v"; done

t "3. storage, 300 readers x 100000 messages, 2% own, all seen: form | heap+toast MB | indexes MB | bytes per message and reader"
q <<'SQL'
CREATE TABLE b.s1 (LIKE b.r1 INCLUDING DEFAULTS); CREATE TABLE b.s2 (LIKE b.r2) WITH (fillfactor = 85); CREATE TABLE b.s2t (LIKE b.r2) WITH (fillfactor = 85);
CREATE TABLE b.s4 (channel_id uuid, user_id uuid, seq bigint, exposed_at timestamptz);
SELECT setseed(0.5);
CREATE TEMP TABLE seen AS SELECT s FROM generate_series(1::bigint, 100000) s WHERE random() >= 0.02;
INSERT INTO b.s1 (user_id, workspace_id, channel_id, last_read_at, exposed) SELECT b.id('u' || u), b.id('w'), b.id('c'), now(), r
  FROM (SELECT range_agg(int8range(s, s + 1)) r FROM seen) x, generate_series(1, 300) u;
INSERT INTO b.s2 SELECT b.id('w'), b.id('c'), NULL, block, b.id('u' || u), bits, NULL
  FROM (SELECT s >> 8 AS block, bit_or(set_bit(repeat('0', 256)::bit(256), (s & 255)::int, 1)) bits FROM seen GROUP BY 1) x, generate_series(1, 300) u ORDER BY block;
INSERT INTO b.s2t SELECT workspace_id, channel_id, NULL, block, user_id, bits, (SELECT array_agg(29000000 + i) FROM generate_series(0, 255) i) FROM b.s2;
INSERT INTO b.s4 SELECT b.id('c'), b.id('u' || u), s, now() FROM generate_series(1, 300) u, generate_series(1::bigint, 3000) s; -- 3% of it, scaled below
CREATE UNIQUE INDEX ON b.s1 (user_id, channel_id); CREATE UNIQUE INDEX ON b.s2 (channel_id, block, user_id);
CREATE UNIQUE INDEX ON b.s2t (channel_id, block, user_id); CREATE UNIQUE INDEX ON b.s4 (channel_id, seq, user_id);
SELECT form, round(pg_table_size(t) * k / 1048576.0, 1), round(pg_indexes_size(t) * k / 1048576.0, 1),
       round(pg_total_relation_size(t) * k / 30000000.0, 3)
FROM (VALUES ('R1 ranges on the row', 'b.s1'::regclass, 1.0), ('R2 bitmap blocks', 'b.s2', 1.0),
             ('R2 with minute per message', 'b.s2t', 1.0), ('row per message and reader (forbidden, reference)', 'b.s4', 100 / 3.0)) v(form, t, k);
SQL

# --- writes: one more message seen, near the tail, by a random reader --------
upd1() { cat >$w/$1.sql <<SQL
\\set u random(1, :users)
\\set s 2 * :n + 2 * random(1, 200)
UPDATE b.$1 SET exposed = exposed + int8multirange(int8range(:s, :s + 1)), updated_at = now()
WHERE user_id = md5('u' || :u)::uuid AND channel_id = md5('c' || :n)::uuid AND NOT exposed @> :s::bigint;
SQL
}
upd2() { cat >$w/$1.sql <<SQL
\\set u random(1, :users)
\\set s 2 * :n + 2 * random(1, 200)
INSERT INTO b.$1 AS e (workspace_id, channel_id, block, user_id, bits$4)
VALUES (md5('w')::uuid, md5('c' || :n)::uuid, :s >> $2, md5('u' || :u)::uuid, set_bit(repeat('0', $3)::bit($3), (:s & ($3 - 1))::int, 1)$5)
ON CONFLICT (channel_id, block, user_id) WHERE channel_id IS NOT NULL
DO UPDATE SET bits = e.bits | EXCLUDED.bits$6 WHERE (e.bits | EXCLUDED.bits) <> e.bits;
SQL
}
upd1 r1; upd1 r1g; upd2 r2 8 256 '' '' ''; upd2 r2k 10 1024 '' '' ''
upd2 r2t 8 256 ', exposed_min' ", (SELECT array_agg(CASE WHEN i = (:s & 255) THEN 29000000 END ORDER BY i) FROM generate_series(0, 255) i)" \
  ', exposed_min = (SELECT array_agg(LEAST(o, n) ORDER BY i) FROM unnest(e.exposed_min, EXCLUDED.exposed_min) WITH ORDINALITY u(o, n, i))'
write() { # table ranges clients users tx -> latency, tps, WAL per write, HOT share
  pgbench -n -f $w/$1.sql -D n=$2 -D users=$4 -c $3 -j $3 -t 200 >/dev/null 2>&1
  q -c "SELECT pg_stat_force_next_flush(), pg_stat_reset_single_table_counters('b.$1'::regclass)" >/dev/null
  a=$(q -c "SELECT pg_current_wal_insert_lsn()")
  r=$(pgbench -n -f $w/$1.sql -D n=$2 -D users=$4 -c $3 -j $3 -t $5 2>&1 | awk '/latency average/{l=$4} /^tps/{t=$3} /number of failed/{f=$6} END{printf "%s ms | %d tps", l, t}')
  z=$(q -c "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '$a')::bigint / ($3 * $5)"); sleep 1
  h=$(q -c "SELECT COALESCE(round(100.0 * n_tup_hot_upd / NULLIF(n_tup_upd, 0)), 0) || '%' FROM pg_stat_user_tables WHERE relid = 'b.$1'::regclass")
  echo "$1 | $2 | $r | $z B WAL | HOT $h"
}
q -c CHECKPOINT
t "4. write, 1 client, 500 readers (at 1 range every write repeats something already seen): table | ranges | latency | tps | WAL per write | HOT"
for n in 1 100 1000 10000; do for x in r1 r1g r2 r2k r2t; do write $x $n 1 500 2000; done; done
t "5. write, 8 clients, same conversation, 500 readers"
for n in 100 1000; do for x in r1 r2 r2t; do write $x $n 8 500 500; done; done
t "6. write, 8 clients, one single reader (tabs of one person; repeats write nothing)"
for n in 100 1000 10000; do for x in r1 r2 r2t; do write $x $n 8 1 500; done; done

# --- the batch count: 50 messages of one author at the tail, 500 readers -----
q -c "VACUUM (ANALYZE) b.r1, b.r1g, b.r1c, b.r2, b.r2k, b.r2t"
seqs="SELECT s FROM generate_series(2 * :n - 49, 2 * :n) s"
contains() { echo "SELECT s, count(e.user_id) FROM ($seqs) m(s) LEFT JOIN b.$1 e ON e.channel_id = md5('c' || :n)::uuid AND e.exposed @> s::bigint AND e.user_id <> md5('u1')::uuid GROUP BY s;"; }
blocks() { echo "SELECT s, count(e.user_id) FROM ($seqs) m(s) LEFT JOIN b.$1 e ON e.channel_id = md5('c' || :n)::uuid AND e.block = (s::bigint >> $2) AND get_bit(e.bits, s & $3) = 1 AND e.user_id <> md5('u1')::uuid GROUP BY s;"; }
contains r1 >$w/c_contains_noindex.sql; contains r1g >$w/c_contains_gist.sql
echo "SELECT s, count(*) FROM (SELECT exposed * int8multirange(int8range(2 * :n - 49, 2 * :n + 1)) x FROM b.r1c WHERE channel_id = md5('c' || :n)::uuid AND user_id <> md5('u1')::uuid OFFSET 0) e, unnest(x) r, generate_series(lower(r), upper(r) - 1) s GROUP BY s;" >$w/c_intersect_btree.sql
blocks r2 8 255 >$w/c_blocks256.sql; blocks r2k 10 1023 >$w/c_blocks1024.sql; blocks r2t 8 255 >$w/c_blocks256_minutes.sql
t "7. batch count, 50 messages x 500 readers: query | ranges | average latency | buffers"
for n in 1 100 1000 10000; do for x in contains_noindex contains_gist intersect_btree blocks256 blocks1024 blocks256_minutes; do
  runs=40; [ $n -ge 1000 ] && case $x in contains*) runs=$((3000 / n));; esac; [ $runs -gt 0 ] || runs=1
  l=$(pgbench -n -f $w/c_$x.sql -D n=$n -t $runs 2>&1 | awk '/latency average/{print $4}')
  b=$(sed "s/^/EXPLAIN (ANALYZE, BUFFERS) /; s/:n/$n/g" $w/c_$x.sql | q | grep -m1 'Buffers' | sed 's/^ *Buffers: //')
  echo "$x | $n | $l ms | $b"
done; done
t "8. plans at 1000 ranges"
for x in contains_gist intersect_btree blocks256; do echo "-- $x"; sed "s/^/EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) /; s/:n/1000/g" $w/c_$x.sql | q; done
t "9. sizes after the writes: table | heap | toast | indexes"
q -c "SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)), pg_size_pretty(COALESCE(pg_total_relation_size(NULLIF(c.reltoastrelid, 0)), 0)), pg_size_pretty(pg_indexes_size(c.oid))
  FROM pg_class c WHERE relnamespace = 'b'::regnamespace AND relname IN ('r1', 'r1g', 'r2', 'r2k', 'r2t') ORDER BY 1"

# --- lock order: batches of two blocks, with and without ORDER BY block ------
for o in ordered unordered; do
  dir='1'; [ $o = unordered ] && dir='CASE WHEN :client_id % 2 = 0 THEN 1 ELSE -1 END'
  echo "INSERT INTO b.r2 AS e (workspace_id, channel_id, block, user_id, bits) SELECT md5('w')::uuid, md5('c1')::uuid, 900 + k, md5('u1')::uuid, set_bit(repeat('0', 256)::bit(256), (random() * 255)::int, 1) FROM generate_series(1, 8) k ORDER BY k * ($dir) ON CONFLICT (channel_id, block, user_id) WHERE channel_id IS NOT NULL DO UPDATE SET bits = e.bits | EXCLUDED.bits;" >$w/lock_$o.sql
done
t "10. eight tabs, eight blocks per write: deadlocks with one lock order | with opposite orders"
dead() { sleep 2; q -c "SELECT deadlocks FROM pg_stat_database WHERE datname = 'nchat'"; }
for o in ordered unordered; do
  a=$(dead); pgbench -n -f $w/lock_$o.sql -c 8 -j 8 -t 10 >/dev/null 2>&1 || true
  echo "$o | $(($(dead) - a)) deadlocks in 80 writes"
done
