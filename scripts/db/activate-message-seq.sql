-- Explicit, approved activation of message sequencing (#1216). Never run by a
-- deploy: scripts/deploy/nchat-prod/message-sequence.sh proves the serving writers
-- and passes what it proved. Locally:
--
--   psql "$MIGRATIONS_DATABASE_URL" -v approval_ref=<ref> \
--     -v writer_releases=blue=<sha>:<release-id>,green=<sha>:<release-id> \
--     -f scripts/db/activate-message-seq.sql
--
-- A missing variable fails the run (psql exits 3): \quit would exit 0 and read as success.
\set ON_ERROR_STOP on
\if :{?approval_ref}
\else
DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'approval_ref is required: activation is never implicit'; END $$;
\endif
\if :{?activation_origin}
\else
\set activation_origin psql
\endif
\if :{?writer_releases}
\else
DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'writer_releases is required: name every serving slot release proved publish-first'; END $$;
\endif

BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '2s';
SELECT message_sequence_private.activate(:'approval_ref', :'writer_releases', :'activation_origin') AS message_sequence;
COMMIT;
