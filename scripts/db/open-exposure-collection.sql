-- Explicit, approved opening of read exposure collection (issue #1364, E7). Never
-- run by a deploy. Checklist: docs/runbooks/read-exposure-rollout-1364.md.
--
--   psql "$MIGRATIONS_DATABASE_URL" -v approval_ref=<ref> \
--     -v writer_releases=<slot>=<sha>:<release-id>[,<slot>=<sha>:<release-id>] \
--     [-v restore_ref=<ref of the recovery record>] \
--     -f scripts/db/open-exposure-collection.sql
--
-- writer_releases names every release that may serve, the rollback target included,
-- each one proved to know the gate. It collects nothing by itself: the processes
-- also need CHAT_MESSAGE_EXPOSURE_ENABLED. It fails with every reason not to open
-- and changes nothing (psql exits 3). A missing variable fails too.
\set ON_ERROR_STOP on
\if :{?restore_ref}
\else
\set restore_ref ''
\endif
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '5s';
SELECT chat.open_exposure_collection(:'approval_ref', :'writer_releases', NULLIF(:'restore_ref', '')) AS exposure_collection;
COMMIT;
