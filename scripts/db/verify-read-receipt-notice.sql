-- Fails (psql exits 3) unless every workspace whose policy has read receipts was
-- given notice of at least that scope, at least seven days ago (issue #1226,
-- decision T-6). It reads what record-read-receipt-notice.sql wrote and changes
-- nothing. A policy saved long before the activation is judged like any other.
--
--   psql "$MIGRATIONS_DATABASE_URL" -f scripts/db/verify-read-receipt-notice.sql
--
-- Before widening one workspace's policy, or allowing names in it, ask about the
-- policy it is going to have:
--
--   psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v mode=<mode> -v reader_names=<true|false> \
--     -f scripts/db/verify-read-receipt-notice.sql
--
-- It cannot see whether an account created after the notice was given it.
\set ON_ERROR_STOP on
\if :{?workspace}
\else
\set workspace ''
\set mode ''
\set reader_names ''
\endif
BEGIN READ ONLY;
SELECT set_config('nchat.notice', jsonb_build_object('workspace', :'workspace', 'mode', :'mode', 'reader_names', :'reader_names')::text, true) IS NOT NULL AS read;

DO $$
DECLARE
    asked     jsonb := current_setting('nchat.notice')::jsonb;
    -- From the narrowest to the widest, as libs/go/platform/readreceiptpolicy.
    modes     text[] := ARRAY['disabled', 'direct', 'direct_and_groups', 'direct_groups_and_channels'];
    uncovered text;
BEGIN
    IF asked->>'workspace' <> '' AND (NOT EXISTS (SELECT 1 FROM chat.workspaces WHERE slug = asked->>'workspace')
        OR asked->>'mode' <> ALL (modes) OR asked->>'reader_names' NOT IN ('true', 'false')) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'name an existing workspace, a mode and reader_names';
    END IF;
    WITH policies AS (
        SELECT id, slug, read_receipts_mode AS mode, read_receipts_reader_names AS names FROM chat.workspaces WHERE asked->>'workspace' = ''
        UNION ALL
        SELECT id, slug, asked->>'mode', asked->>'reader_names' = 'true' FROM chat.workspaces WHERE slug = asked->>'workspace'
    )
    SELECT string_agg(p.slug || ' (' || p.mode || CASE WHEN p.names THEN ', names' ELSE '' END || ')', '; ' ORDER BY p.slug) INTO uncovered
    FROM policies p
    WHERE p.mode <> 'disabled' AND NOT EXISTS (
        SELECT 1 FROM auth.admin_audit_events e
        WHERE e.resource = 'admin.workspace:' || p.id AND e.action = 'admin.policy.read_receipts.notice' AND e.result = 'success'
          AND array_position(modes, e.metadata->>'mode') >= array_position(modes, p.mode)
          -- Names reach groups and channels only.
          AND (e.metadata->>'reader_names' = 'true' OR NOT p.names OR p.mode = 'direct')
          AND (e.metadata->>'published_at')::timestamptz <= now() - interval '168 hours');
    IF uncovered IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'no notice of this scope seven days old: ' || uncovered;
    END IF;
END;
$$;
COMMIT;
