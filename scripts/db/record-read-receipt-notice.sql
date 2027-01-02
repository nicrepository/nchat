-- Records in the administrative audit trail that the users of a workspace WERE
-- given notice of individual read receipts (issue #1226, decision T-6). Run it
-- after the notice went out, never before: it is evidence, not a schedule.
-- Procedure and texts: docs/runbooks/read-receipt-notice-1226.md.
--
--   psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v notice_version=<version> \
--     -v mode=<direct|direct_and_groups|direct_groups_and_channels> -v reader_names=<true|false> \
--     -v published_at='<timestamp with offset>' -v channel='<where it was published>' \
--     -v responsible_email=<account of who published it> \
--     -f scripts/db/record-read-receipt-notice.sql
--
-- mode and reader_names are the widest scope the text described. It changes no
-- policy, no capability and no receipt. A missing variable is a syntax error and
-- records nothing.
--
-- It tells the seven days and the scope, and nobody's name: it marks no one as given
-- notice. Who is a member when this runs does not say whom the notice reached. Those
-- it did reach are named with record-read-receipt-notice-recipients.sql, and nothing
-- is collected from the others.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('nchat.notice', jsonb_build_object(
    'workspace', :'workspace', 'version', btrim(:'notice_version'), 'mode', :'mode', 'reader_names', :'reader_names',
    'published_at', :'published_at', 'channel', btrim(:'channel'), 'responsible', :'responsible_email')::text, true) IS NOT NULL AS read;

DO $$
DECLARE
    notice       jsonb := current_setting('nchat.notice')::jsonb;
    v_workspace  uuid := (SELECT id FROM chat.workspaces WHERE slug = notice->>'workspace');
    v_user       uuid := (SELECT id FROM auth.users WHERE lower(email::text) = lower(notice->>'responsible') AND status = 'active' AND deleted_at IS NULL);
    v_published  timestamptz := (notice->>'published_at')::timestamptz;
    v_problem    text;
BEGIN
    v_problem := CASE
        WHEN v_workspace IS NULL THEN 'no such workspace'
        WHEN v_user IS NULL THEN 'responsible_email is not an active account'
        WHEN notice->>'mode' NOT IN ('direct', 'direct_and_groups', 'direct_groups_and_channels') THEN 'mode is not a scope of receipts'
        WHEN notice->>'reader_names' NOT IN ('true', 'false') THEN 'reader_names must be true or false'
        WHEN notice->>'version' = '' OR notice->>'channel' = '' THEN 'notice_version and channel are required'
        -- isfinite: -infinity would be seven days old for ever.
        WHEN NOT isfinite(v_published) OR v_published > now() THEN 'published_at must be a moment that has passed'
    END;
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = v_problem;
    END IF;
    INSERT INTO auth.admin_audit_events (actor_user_id, action, resource, result, metadata)
    VALUES (v_user, 'admin.policy.read_receipts.notice', 'admin.workspace:' || v_workspace, 'success', jsonb_build_object(
        'workspace_id', v_workspace::text, 'notice_version', notice->>'version', 'mode', notice->>'mode',
        'reader_names', notice->>'reader_names', 'published_at', to_char(v_published AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'channel', notice->>'channel', 'responsible_user_id', v_user::text));
END;
$$;
COMMIT;
