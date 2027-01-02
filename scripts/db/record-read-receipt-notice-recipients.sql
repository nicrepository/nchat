-- Records who WAS given a notice (issue #1364, E7; decision T-6 of #1226): those the
-- publication reached, and whoever was given the text later, with the invitation or
-- the first access instructions. Until this runs for them, nothing of theirs is
-- collected. The names come from the evidence of the delivery (the list it was sent
-- to), never from who is a member now. Nobody is asked to confirm anything, and an
-- account being created, reactivated or signing in is no delivery.
-- Procedure: docs/runbooks/read-receipt-notice-1226.md, "Destinatários".
--
--   psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v notice_version=<version> \
--     -v recipients='<e-mail>,<e-mail>' -v delivered_at='<timestamp with offset>' \
--     -v channel='<how it was delivered>' -v responsible_email=<account of who delivered it> \
--     -f scripts/db/record-read-receipt-notice-recipients.sql
--
-- The version has to be one record-read-receipt-notice.sql recorded for the
-- workspace: its scope is the one they were told of. Every recipient has to be an
-- active member already, or nothing is recorded. For those the publication reached,
-- delivered_at is its published_at. For the others there are no seven days to wait.
-- The trail keeps who, by id, and no e-mail.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('nchat.notice', jsonb_build_object(
    'workspace', :'workspace', 'version', btrim(:'notice_version'), 'recipients', :'recipients', 'delivered_at', :'delivered_at',
    'channel', btrim(:'channel'), 'responsible', :'responsible_email')::text, true) IS NOT NULL AS read;

DO $$
DECLARE
    notice       jsonb := current_setting('nchat.notice')::jsonb;
    v_workspace  uuid := (SELECT id FROM chat.workspaces WHERE slug = notice->>'workspace');
    v_user       uuid := (SELECT id FROM auth.users WHERE lower(email::text) = lower(notice->>'responsible') AND status = 'active' AND deleted_at IS NULL);
    v_delivered  timestamptz := (notice->>'delivered_at')::timestamptz;
    v_emails     text[] := ARRAY(SELECT DISTINCT lower(btrim(e)) FROM unnest(string_to_array(notice->>'recipients', ',')) e WHERE btrim(e) <> '');
    v_recipients uuid[];
    v_published  jsonb;
    v_problem    text;
BEGIN
    SELECT metadata INTO v_published FROM auth.admin_audit_events
    WHERE resource = 'admin.workspace:' || v_workspace AND action = 'admin.policy.read_receipts.notice' AND result = 'success'
      AND metadata->>'notice_version' = notice->>'version'
    ORDER BY occurred_at DESC, id DESC LIMIT 1;
    SELECT array_agg(u.id) INTO v_recipients FROM auth.users u
    JOIN chat.workspace_members m ON m.user_id = u.id AND m.workspace_id = v_workspace AND m.status = 'active'
    WHERE lower(u.email::text) = ANY (v_emails) AND u.status = 'active' AND u.deleted_at IS NULL;
    v_problem := CASE
        WHEN v_workspace IS NULL THEN 'no such workspace'
        WHEN v_user IS NULL THEN 'responsible_email is not an active account'
        WHEN v_published IS NULL THEN 'no notice of this version was recorded for this workspace'
        WHEN notice->>'channel' = '' THEN 'channel is required'
        WHEN NOT isfinite(v_delivered) OR v_delivered > now() THEN 'delivered_at must be a moment that has passed'
        WHEN v_delivered < (v_published->>'published_at')::timestamptz THEN 'delivered_at is before this version was published'
        WHEN cardinality(v_emails) = 0 OR COALESCE(cardinality(v_recipients), 0) <> cardinality(v_emails)
            THEN format('%s of %s recipients are active members of this workspace', COALESCE(cardinality(v_recipients), 0), cardinality(v_emails))
    END;
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = v_problem;
    END IF;
    INSERT INTO chat.read_receipt_informed (workspace_id, user_id, mode, reader_names, notice_version, informed_at)
    SELECT v_workspace, r, v_published->>'mode', v_published->>'reader_names' = 'true', notice->>'version', v_delivered
    FROM unnest(v_recipients) r ON CONFLICT DO NOTHING;
    -- A context handed out before this belongs to somebody who had not been told.
    INSERT INTO chat.access_marks AS m (scope_id, user_id) SELECT v_workspace, r FROM unnest(v_recipients) r ORDER BY r
    ON CONFLICT (scope_id, user_id) DO UPDATE SET mark = EXCLUDED.mark;
    INSERT INTO auth.admin_audit_events (actor_user_id, action, resource, result, metadata)
    SELECT v_user, 'admin.policy.read_receipts.notice_delivered', 'admin.user:' || r, 'success', jsonb_build_object(
        'workspace_id', v_workspace::text, 'notice_version', notice->>'version', 'mode', v_published->>'mode',
        'reader_names', v_published->>'reader_names', 'channel', notice->>'channel', 'responsible_user_id', v_user::text,
        'delivered_at', to_char(v_delivered AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
    FROM unnest(v_recipients) r;
END;
$$;
COMMIT;
