-- Issue #1364, E7 (decision T-6 of #1226): what has to be true before a read
-- exposure is collected, decided by the database and not by a configuration.
--
-- CHAT_MESSAGE_EXPOSURE_ENABLED says that a process may try. This says whether it
-- may succeed, for every slot, release and service at once:
--   exposure_gate          one row, closed. Only open_exposure_collection opens it,
--                          after exposure_gate_problems found none, and only for this
--                          database: a logical restore is another one, and is closed.
--   read_receipt_informed  who was given notice, and of what scope. Without a row that
--                          covers the policy of now, nothing of that reader is stored.
--                          Creating an account, signing in or opening NChat adds none.
-- Both are written by the migration owner's scripts (scripts/db) alone.
--
-- Two triggers hold it for writers that never heard of it, an older release and
-- SQL typed by hand included: one stores no exposure the gate does not allow, and one
-- refuses to widen a workspace's policy without a notice while the gate is open.
-- Widening takes the gate's row FOR SHARE and opening takes it FOR UPDATE, so
-- neither can miss the other. Lock order: the workspace, then the gate.
--
-- Nothing here is a consent: nobody is asked to confirm anything.
--
-- Blue/Green: additive. The gate starts closed, so an older release with the
-- capability on stops storing exposures. Everything else in chat is untouched.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat.exposure_gate (
    singleton         BOOLEAN     PRIMARY KEY DEFAULT true CHECK (singleton),
    is_open           BOOLEAN     NOT NULL DEFAULT false,
    -- A recovery happened since: opening again has to say what was done about it.
    recovery_pending  BOOLEAN     NOT NULL DEFAULT false,
    -- The database it was last opened in, as message_sequence_private.activation.
    database_oid      OID,
    system_identifier BIGINT,
    approval_ref      TEXT,
    writer_releases   TEXT,
    changed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- What this migration and 000086 to 000088 installed. A later migration that
    -- changes one of those objects has to store chat.exposure_controls() again.
    controls          JSONB       NOT NULL,
    CONSTRAINT exposure_gate_open_check CHECK (NOT is_open OR (NOT recovery_pending
        AND database_oid IS NOT NULL AND system_identifier IS NOT NULL AND approval_ref IS NOT NULL AND writer_releases IS NOT NULL))
);

-- One row per scope the reader was told of, never when they read it. As in the
-- other tables of chat there is no foreign key on user_id.
CREATE TABLE chat.read_receipt_informed (
    workspace_id   UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    user_id        UUID        NOT NULL,
    mode           TEXT        NOT NULL,
    reader_names   BOOLEAN     NOT NULL,
    notice_version TEXT        NOT NULL,
    informed_at    TIMESTAMPTZ NOT NULL,
    CONSTRAINT read_receipt_informed_pkey PRIMARY KEY (workspace_id, user_id, mode, reader_names),
    CONSTRAINT read_receipt_informed_mode_check
        CHECK (mode IN ('direct', 'direct_and_groups', 'direct_groups_and_channels'))
);

-- ── The rule about scopes, once ─────────────────────────────────────────────

-- "What is wanted is within what there is". From the narrowest mode to the widest,
-- as libs/go/platform/readreceiptpolicy; names reach groups and channels only.
CREATE FUNCTION chat.read_receipt_scope_covers(p_mode text, p_names boolean, p_have_mode text, p_have_names boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT COALESCE(array_position(modes, p_have_mode) >= array_position(modes, p_mode)
        AND (p_have_names OR NOT p_names OR p_mode IN ('disabled', 'direct')), false)
    FROM (SELECT ARRAY['disabled', 'direct', 'direct_and_groups', 'direct_groups_and_channels']) AS m (modes)
$$;

-- A notice of at least that scope, recorded for that workspace, 168 hours old. The
-- only judge of a notice: verify-read-receipt-notice.sql, the policy guard and the
-- opening all ask it. A record that cannot be read is no notice, and no error.
-- PL/pgSQL and not SQL, so that auth is resolved when it runs.
CREATE FUNCTION chat.read_receipt_notice_covers(p_workspace_id uuid, p_mode text, p_names boolean) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
    RETURN p_mode = 'disabled' OR EXISTS (
        SELECT 1 FROM auth.admin_audit_events e
        WHERE e.resource = 'admin.workspace:' || p_workspace_id AND e.action = 'admin.policy.read_receipts.notice'
          AND e.result = 'success' AND e.metadata->>'workspace_id' = p_workspace_id::text
          AND btrim(e.metadata->>'notice_version') <> '' AND btrim(e.metadata->>'channel') <> ''
          AND btrim(e.metadata->>'responsible_user_id') <> ''
          AND chat.read_receipt_scope_covers(p_mode, p_names, e.metadata->>'mode', COALESCE(e.metadata->>'reader_names', '') = 'true')
          AND CASE WHEN e.metadata->>'published_at' ~ '^\d{4}-' AND pg_input_is_valid(e.metadata->>'published_at', 'timestamptz')
              THEN (e.metadata->>'published_at')::timestamptz <= LEAST(e.occurred_at, now() - interval '168 hours')
              ELSE false END);
END;
$$;

-- ── What a request asks ─────────────────────────────────────────────────────

CREATE FUNCTION chat.exposure_collection_open() RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM chat.exposure_gate g
        WHERE g.is_open AND g.database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND g.system_identifier = (SELECT system_identifier FROM pg_control_system()))
$$;

CREATE FUNCTION chat.reader_was_informed(p_workspace_id uuid, p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM chat.workspaces w
        JOIN chat.read_receipt_informed i ON i.workspace_id = w.id AND i.user_id = p_user_id
        WHERE w.id = p_workspace_id
          AND chat.read_receipt_scope_covers(w.read_receipts_mode, w.read_receipts_reader_names, i.mode, i.reader_names))
$$;

-- STABLE: it looks with the snapshot of the statement that writes, so it agrees
-- with what that statement was authorized by (decision T-2). No row, no error, as
-- the barrier of 000088, which comes after it by name.
CREATE FUNCTION chat.message_exposure_collection_gate() RETURNS trigger
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_least text := 'direct_groups_and_channels';
BEGIN
    IF NEW.dm_conversation_id IS NOT NULL THEN
        SELECT CASE type WHEN 'direct' THEN 'direct' WHEN 'group' THEN 'direct_and_groups' END INTO v_least
        FROM chat.dm_conversations WHERE id = NEW.dm_conversation_id;
    END IF;
    IF chat.exposure_collection_open() AND chat.reader_was_informed(NEW.workspace_id, NEW.user_id)
        AND EXISTS (SELECT 1 FROM chat.workspaces w
                    WHERE w.id = NEW.workspace_id AND chat.read_receipt_scope_covers(v_least, false, w.read_receipts_mode, false)) THEN
        RETURN NEW;
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER message_exposure_collection_gate BEFORE INSERT ON chat.message_exposure
    FOR EACH ROW EXECUTE FUNCTION chat.message_exposure_collection_gate();

-- ── What changing a policy asks ─────────────────────────────────────────────

-- Narrowing, closing and saving the same again are always allowed, and so is
-- anything while the gate is closed: opening judges what it finds. SECURITY DEFINER:
-- the runtime roles cannot lock the gate. A gate that is not there counts as open.
CREATE FUNCTION chat.read_receipt_policy_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_open boolean;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF chat.read_receipt_scope_covers(NEW.read_receipts_mode, NEW.read_receipts_reader_names,
                                          OLD.read_receipts_mode, OLD.read_receipts_reader_names) THEN
            RETURN NEW;
        END IF;
    END IF;
    SELECT is_open INTO v_open FROM chat.exposure_gate FOR SHARE;
    IF v_open IS NOT FALSE AND NOT chat.read_receipt_notice_covers(NEW.id, NEW.read_receipts_mode, NEW.read_receipts_reader_names) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'read_receipt_notice_required',
            MESSAGE = 'no notice of this read receipt scope seven days old';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.read_receipt_policy_guard() FROM PUBLIC;
CREATE TRIGGER read_receipt_policy_guard_update BEFORE UPDATE ON chat.workspaces FOR EACH ROW
    WHEN ((OLD.id, OLD.read_receipts_mode, OLD.read_receipts_reader_names)
        IS DISTINCT FROM (NEW.id, NEW.read_receipts_mode, NEW.read_receipts_reader_names))
    EXECUTE FUNCTION chat.read_receipt_policy_guard();
CREATE TRIGGER read_receipt_policy_guard_insert BEFORE INSERT ON chat.workspaces FOR EACH ROW
    WHEN (NEW.read_receipts_mode <> 'disabled')
    EXECUTE FUNCTION chat.read_receipt_policy_guard();

-- ── What opening asks ───────────────────────────────────────────────────────

-- The objects of 000086 to 000089, as the catalog describes them. NOT NULL
-- constraints are left out: they only have a name from PostgreSQL 18 on. So are the
-- parentheses of a trigger: a dump and restore writes those of its WHEN differently.
CREATE FUNCTION chat.exposure_controls() RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_object_agg(key, definition) FROM (
        SELECT 'trigger:' || t.tgrelid::regclass || '.' || t.tgname AS key,
               jsonb_build_array(translate(pg_get_triggerdef(t.oid), '()', ''), t.tgenabled) AS definition
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE p.pronamespace = 'chat'::regnamespace AND p.proname IN ('rotate_access_mark',
            'message_exposure_reader_barrier', 'message_exposure_collection_gate', 'read_receipt_policy_guard')
        UNION ALL
        SELECT 'function:' || p.oid::regprocedure, jsonb_build_array(pg_get_functiondef(p.oid), pg_get_userbyid(p.proowner))
        FROM pg_proc p
        WHERE p.pronamespace = 'chat'::regnamespace AND p.proname IN ('message_exposure_minutes_match', 'rotate_access_mark',
            'account_permanently_deleted', 'message_exposure_reader_barrier', 'remove_deleted_account_exposures',
            'read_receipt_scope_covers', 'read_receipt_notice_covers', 'exposure_collection_open', 'reader_was_informed',
            'message_exposure_collection_gate', 'read_receipt_policy_guard', 'exposure_controls', 'exposure_gate_problems',
            'open_exposure_collection', 'close_exposure_collection')
        UNION ALL
        SELECT 'constraint:' || c.conrelid::regclass || '.' || c.conname, jsonb_build_array(pg_get_constraintdef(c.oid), c.convalidated)
        FROM pg_constraint c
        WHERE c.contype <> 'n' AND (c.conrelid IN ('chat.message_exposure'::regclass, 'chat.access_marks'::regclass,
            'chat.exposure_gate'::regclass, 'chat.read_receipt_informed'::regclass) OR c.conname = 'workspaces_read_receipts_mode_check')
        UNION ALL
        SELECT 'index:' || i.indexrelid::regclass, jsonb_build_array(pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready)
        FROM pg_index i WHERE i.indrelid = 'chat.message_exposure'::regclass
        UNION ALL
        SELECT 'column:' || a.attname, jsonb_build_array(pg_get_expr(d.adbin, d.adrelid), a.attnotnull, format_type(a.atttypid, a.atttypmod))
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
        WHERE a.attrelid = 'chat.workspaces'::regclass AND a.attname LIKE 'read\_receipts\_%' AND NOT a.attisdropped
    ) AS objects
$$;

-- One line per reason not to open, none when there is none. It changes nothing.
-- It reads whole tables, so it is for an operator and never for a request.
-- p_restored: the caller accounts for a recovery (open_exposure_collection).
CREATE FUNCTION chat.exposure_gate_problems(p_restored boolean DEFAULT false) RETURNS SETOF text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    g        chat.exposure_gate%ROWTYPE;
    v_found  text;
    v_count  bigint;
BEGIN
    SELECT * INTO g FROM chat.exposure_gate;
    IF NOT FOUND THEN
        RETURN NEXT 'gate: its row is missing';
        RETURN;
    END IF;
    IF NOT p_restored AND (g.recovery_pending OR g.database_oid IS NOT NULL AND (g.database_oid, g.system_identifier)
        IS DISTINCT FROM ((SELECT oid FROM pg_database WHERE datname = current_database()), (SELECT system_identifier FROM pg_control_system()))) THEN
        RETURN NEXT 'recovery: this database was restored or repaired since the last opening; opening needs restore_ref';
    END IF;

    -- 000086 to 000089, applied by the runner and still what they installed.
    IF to_regclass('public.schema_migrations') IS NULL THEN
        RETURN NEXT 'migrations: there is no record of what was applied';
    ELSIF EXISTS (SELECT 1 FROM public.schema_migrations WHERE dirty OR in_progress)
        OR 4 <> (SELECT count(*) FROM public.schema_migrations WHERE domain = 'chat' AND filename ~ '^0000(86|87|88|89)_') THEN
        RETURN NEXT 'migrations: chat/000086 to 000089 are not all applied, or one is dirty';
    END IF;
    SELECT string_agg(COALESCE(o.key, n.key), ', ' ORDER BY COALESCE(o.key, n.key)) INTO v_found
    FROM jsonb_each(g.controls) o FULL JOIN jsonb_each(chat.exposure_controls()) n ON n.key = o.key
    WHERE o.value IS DISTINCT FROM n.value;
    IF v_found IS NOT NULL THEN
        RETURN NEXT 'schema: missing or changed since the migration: ' || v_found;
    END IF;
    -- 14 of the access marks, the barrier, the gate and the two of the policy.
    SELECT count(*) INTO v_count FROM jsonb_each(chat.exposure_controls()) c WHERE c.key LIKE 'trigger:%' AND c.value->>1 IN ('O', 'A');
    IF v_count <> 18 THEN
        RETURN NEXT format('triggers: %s of 18 are enabled', v_count);
    END IF;
    SELECT string_agg(w.slug, ', ' ORDER BY w.slug) INTO v_found
    FROM chat.workspaces w WHERE NOT EXISTS (SELECT 1 FROM chat.access_marks m
        WHERE m.scope_id = w.id AND m.user_id = '00000000-0000-0000-0000-000000000000');
    IF v_found IS NOT NULL THEN
        RETURN NEXT 'access marks: missing for workspaces ' || v_found;
    END IF;
    IF to_regrole('nchat_app') IS NOT NULL AND EXISTS (
        SELECT 1 FROM unnest(ARRAY['chat.exposure_gate', 'chat.read_receipt_informed', 'chat.access_marks']) t
        WHERE has_table_privilege('nchat_app', t, 'INSERT, UPDATE, DELETE, TRUNCATE')
           OR has_any_column_privilege('nchat_app', t, 'INSERT, UPDATE')) THEN
        RETURN NEXT 'grants: the runtime can write the gate, the notices or the marks; run grant-runtime.sql';
    END IF;

    SELECT string_agg(format('%s (%s%s)', w.slug, w.read_receipts_mode, CASE WHEN w.read_receipts_reader_names THEN ', names' END), '; ' ORDER BY w.slug)
    INTO v_found FROM chat.workspaces w
    WHERE NOT chat.read_receipt_notice_covers(w.id, w.read_receipts_mode, w.read_receipts_reader_names);
    IF v_found IS NOT NULL THEN
        RETURN NEXT 'notice: none of this scope seven days old: ' || v_found;
    END IF;

    -- The gate of #1216, and the same messages verify-unread-seq.sql counts.
    BEGIN
        PERFORM message_sequence_private.verify_runtime();
        IF message_sequence_private.activation_state() <> 'active' THEN
            RETURN NEXT 'message sequence: not active';
        END IF;
        SELECT count(*) INTO v_count FROM chat.messages WHERE message_seq IS NULL AND status IN ('active', 'deleted');
        IF v_count > 0 THEN
            RETURN NEXT format('message sequence: %s messages without one', v_count);
        END IF;
        -- A bit past what its conversation ever numbered is a bit of nothing.
        SELECT count(*) INTO v_count FROM chat.message_exposure e
        LEFT JOIN message_sequence_private.counters c ON c.workspace_id = e.workspace_id
            AND c.channel_id IS NOT DISTINCT FROM e.channel_id AND c.dm_conversation_id IS NOT DISTINCT FROM e.dm_conversation_id
        WHERE c.workspace_id IS NULL
           OR (e.block << 8) + position(B'1' IN e.bits) - 1 <= c.next_history_seq
           OR (e.block << 8) + 256 - position('1' IN reverse(e.bits::text)) > c.last_seq;
        IF v_count > 0 THEN
            RETURN NEXT format('exposures: %s rows refer to sequences their conversation does not have', v_count);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RETURN NEXT 'message sequence: ' || SQLERRM;
    END;
    IF EXISTS (SELECT 1 FROM (SELECT DISTINCT user_id FROM chat.message_exposure) e WHERE chat.account_permanently_deleted(e.user_id)) THEN
        RETURN NEXT 'exposures: some belong to accounts permanently deleted; repeat their removal';
    END IF;
END;
$$;

-- Opens collection for this database, or raises every problem and changes nothing.
-- p_writer_releases names each release that may serve, the rollback target
-- included; proving them is the caller's, the database cannot see a Deployment.
-- p_restore_ref, needed after a recovery, refers to the record of what was done.
CREATE FUNCTION chat.open_exposure_collection(p_approval_ref text, p_writer_releases text, p_restore_ref text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    reference constant text := '^[A-Za-z0-9#._:/-]{3,200}$';
    v_open     boolean;
    v_problems text;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'collection is opened under READ COMMITTED only';
    END IF;
    IF p_approval_ref IS NULL OR p_approval_ref !~ reference OR p_restore_ref !~ reference OR p_writer_releases IS NULL
        OR p_writer_releases !~ '^[a-z]+=[0-9a-f]{40}:[0-9a-f]{64}(,[a-z]+=[0-9a-f]{40}:[0-9a-f]{64})*$' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'opening needs an approval reference and every release that may serve';
    END IF;
    -- From here no policy can widen until this ends, and one that was widening has.
    SELECT is_open INTO v_open FROM chat.exposure_gate FOR UPDATE;
    SELECT string_agg(p, E'\n') INTO v_problems FROM chat.exposure_gate_problems(p_restore_ref IS NOT NULL) p;
    IF v_problems IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'read exposure collection stays closed: ' || v_problems;
    END IF;
    IF v_open AND p_restore_ref IS NULL THEN
        RETURN 'already open';
    END IF;
    UPDATE chat.exposure_gate SET is_open = true, recovery_pending = false, approval_ref = p_approval_ref,
        writer_releases = p_writer_releases, changed_at = now(),
        database_oid = (SELECT oid FROM pg_database WHERE datname = current_database()),
        system_identifier = (SELECT system_identifier FROM pg_control_system());
    -- What was on a screen before this moment was not to be collected.
    UPDATE chat.access_marks m SET mark = gen_random_uuid() FROM chat.workspaces w
    WHERE m.scope_id = w.id AND m.user_id = '00000000-0000-0000-0000-000000000000';
    INSERT INTO auth.admin_audit_events (action, resource, result, metadata)
    VALUES ('admin.policy.read_receipts.collection', 'admin.exposure_gate', 'success', jsonb_strip_nulls(jsonb_build_object(
        'state', 'open', 'approval_ref', p_approval_ref, 'writer_releases', p_writer_releases,
        'restore_ref', p_restore_ref, 'database_role', session_user)));
    RETURN 'opened';
END;
$$;

-- Closes it, always and at once, for every process that is running: no receipt,
-- cursor or policy is touched. p_recovery: the database is being restored or
-- repaired, and opening again will have to account for it.
CREATE FUNCTION chat.close_exposure_collection(p_reason text, p_recovery boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_open boolean;
BEGIN
    SELECT is_open INTO v_open FROM chat.exposure_gate FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'the row of the exposure gate is missing';
    END IF;
    UPDATE chat.exposure_gate SET is_open = false, recovery_pending = recovery_pending OR p_recovery, changed_at = now();
    UPDATE chat.access_marks m SET mark = gen_random_uuid() FROM chat.workspaces w
    WHERE m.scope_id = w.id AND m.user_id = '00000000-0000-0000-0000-000000000000';
    INSERT INTO auth.admin_audit_events (action, resource, result, metadata)
    VALUES ('admin.policy.read_receipts.collection', 'admin.exposure_gate', 'success', jsonb_build_object(
        'state', 'closed', 'reason', p_reason, 'recovery', p_recovery, 'database_role', session_user));
    RETURN CASE WHEN v_open THEN 'closed' ELSE 'already closed' END;
END;
$$;

REVOKE ALL ON FUNCTION chat.exposure_controls(), chat.exposure_gate_problems(boolean),
    chat.open_exposure_collection(text, text, text), chat.close_exposure_collection(text, boolean) FROM PUBLIC;

INSERT INTO chat.exposure_gate (controls) VALUES (chat.exposure_controls());

-- grant-runtime.sql repeats this after its broad grant.
DO $$
BEGIN
    IF to_regrole('nchat_app') IS NOT NULL THEN
        REVOKE ALL ON chat.exposure_gate, chat.read_receipt_informed FROM nchat_app;
        GRANT SELECT ON chat.exposure_gate, chat.read_receipt_informed TO nchat_app;
    END IF;
END;
$$;

COMMIT;
