-- One of eight concurrent tabs of the same reader (-v tab=0..7). Each statement
-- names ids of three different blocks, in an order of its own.
\set ON_ERROR_STOP on
\i /poc/expose.sql
\o /dev/null
SELECT format('EXECUTE expose(%L, %L, %L, %L)', r.ws, r.reader, r.ch, (
           SELECT array_agg(id ORDER BY random()) FROM chat.messages m
           WHERE m.channel_id = r.ch AND m.message_seq IN (n, (n + 255) % 600 + 1, (n + 511) % 600 + 1)))
FROM poc.race r, generate_series(1, 600) n WHERE n % 8 = :tab ORDER BY random() \gexec