-- Whether read exposure collection may be opened, or stay open (issue #1364, E7).
-- Read-only. It prints the state and fails (psql exits 3) with every reason not to,
-- the same ones open-exposure-collection.sql refuses for. It reads whole tables:
-- run it in a quiet moment. It cannot see which releases are deployed.
--
--   psql "$MIGRATIONS_DATABASE_URL" -f scripts/db/verify-exposure-collection.sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL client_min_messages = notice;
DO $$
DECLARE
    v_problems text := (SELECT string_agg(p, E'\n') FROM chat.exposure_gate_problems() p);
    v_readers  record;
BEGIN
    RAISE NOTICE 'collection: %', CASE WHEN chat.exposure_collection_open() THEN 'open' ELSE 'closed' END;
    FOR v_readers IN
        SELECT w.slug, count(*) AS members, count(*) FILTER (WHERE chat.reader_was_informed(w.id, m.user_id)) AS informed
        FROM chat.workspaces w JOIN chat.workspace_members m ON m.workspace_id = w.id AND m.status = 'active'
        WHERE w.read_receipts_mode <> 'disabled' GROUP BY w.slug ORDER BY w.slug
    LOOP
        RAISE NOTICE 'workspace %: % of % active members informed; nothing is collected from the others',
            v_readers.slug, v_readers.informed, v_readers.members;
    END LOOP;
    IF v_problems IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'read exposure collection may not be open: ' || v_problems;
    END IF;
END;
$$;
COMMIT;
