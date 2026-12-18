-- Message sequence expansion (#1216). Expands only: no sequence is assigned until
-- an operator runs scripts/db/activate-message-seq.sql (see the runbook).
-- Sequences are unique and increasing per conversation in commit order. Gaps are
-- allowed (ON CONFLICT and rollbacks consume numbers): never derive counts from them.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Catalog-only change: ACCESS EXCLUSIVE is held for this transaction, which builds
-- no index (the unique indexes are migration 000079, under SHARE).
ALTER TABLE chat.messages ADD COLUMN message_seq bigint;
ALTER TABLE chat.messages ADD COLUMN message_seq_history boolean NOT NULL DEFAULT true;

CREATE SCHEMA message_sequence_private;
REVOKE ALL ON SCHEMA message_sequence_private FROM PUBLIC;

CREATE TABLE message_sequence_private.counters (
    workspace_id uuid NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    channel_id uuid,
    dm_conversation_id uuid,
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    next_history_seq bigint NOT NULL DEFAULT -1 CHECK (next_history_seq < 0),
    history_before_at timestamptz,
    history_before_id uuid,
    CHECK ((history_before_at IS NULL) = (history_before_id IS NULL)),
    CHECK ((channel_id IS NULL) <> (dm_conversation_id IS NULL)),
    UNIQUE NULLS NOT DISTINCT (workspace_id, channel_id, dm_conversation_id),
    FOREIGN KEY (workspace_id, channel_id) REFERENCES chat.channels (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, dm_conversation_id) REFERENCES chat.dm_conversations (workspace_id, id) ON DELETE CASCADE
);

-- The one activation. Its absence means "expanded, never activated"; a reactivation
-- after an interruption is a reviewed recovery, never a second row.
CREATE TABLE message_sequence_private.activation (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    activated_at timestamptz NOT NULL,
    activated_by name NOT NULL DEFAULT session_user,
    activation_origin text NOT NULL CHECK (activation_origin ~ '^(psql|github:[0-9]+:[0-9]+:[0-9]+)$'),
    database_oid oid NOT NULL,
    -- With database_oid, identifies the database across clusters: every cluster
    -- initialized from the same manifest gives its first database the same OID.
    system_identifier bigint NOT NULL,
    control_definitions jsonb NOT NULL,
    control_identities jsonb NOT NULL,
    approval_ref text NOT NULL CHECK (approval_ref ~ '^[A-Za-z0-9#._:/-]{3,200}$'),
    writer_releases text NOT NULL CHECK (writer_releases ~ '^[a-z]+=[0-9a-f]{40}:[0-9a-f]{64}(,[a-z]+=[0-9a-f]{40}:[0-9a-f]{64})*$')
);

CREATE TABLE message_sequence_private.recovery_audit (
    recovered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    recovered_by name NOT NULL DEFAULT session_user,
    approval_ref text NOT NULL CHECK (approval_ref ~ '^[A-Za-z0-9#._:/-]{3,200}$'),
    backup_proof text NOT NULL CHECK (backup_proof ~ '^[0-9a-f]{64}$'),
    recovery_kind text NOT NULL CHECK (recovery_kind IN ('restore', 'assignment')),
    source_database oid NOT NULL,
    restored_database oid NOT NULL,
    source_system_identifier bigint NOT NULL,
    restored_system_identifier bigint NOT NULL
);

CREATE TABLE message_sequence_private.installation (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    control_definitions jsonb NOT NULL
);

CREATE FUNCTION message_sequence_private.lock_target(p_workspace uuid, p_channel uuid, p_dm uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM id FROM chat.workspaces WHERE id = p_workspace FOR KEY SHARE;
    IF p_channel IS NOT NULL THEN
        PERFORM id FROM chat.channels WHERE workspace_id = p_workspace AND id = p_channel FOR KEY SHARE;
    ELSE
        PERFORM id FROM chat.dm_conversations WHERE workspace_id = p_workspace AND id = p_dm FOR KEY SHARE;
    END IF;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'message sequence target is missing';
    END IF;
END;
$$;

-- Runs as the writer. The 'fenced' argument (set by activation) refuses legacy
-- pending writes; without it, legacy writers keep working against the expansion.
CREATE FUNCTION message_sequence_private.guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    fenced constant boolean := TG_NARGS = 1 AND TG_ARGV[0] = 'fenced';
BEGIN
    IF fenced AND NEW.status = 'pending_link_scan' THEN
        -- Reject before the constraint can include the message body in error detail.
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'legacy pending messages are disabled';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.message_seq IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'explicit message sequence is forbidden';
        END IF;
        RETURN NEW;
    END IF;
    IF (NEW.id, NEW.workspace_id, NEW.channel_id, NEW.dm_conversation_id, NEW.created_at, NEW.message_seq_history)
        IS DISTINCT FROM (OLD.id, OLD.workspace_id, OLD.channel_id, OLD.dm_conversation_id, OLD.created_at, OLD.message_seq_history) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence identity is immutable';
    END IF;
    IF NEW.message_seq IS NOT DISTINCT FROM OLD.message_seq THEN
        RETURN NEW;
    END IF;
    -- The only sequence write after INSERT: the owner's backfill of a historical row.
    IF OLD.message_seq_history AND OLD.message_seq IS NULL AND NEW.message_seq <= 0 AND OLD.status = NEW.status
        AND OLD.status IN ('active', 'deleted')
        AND current_user = (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'message_sequence_private') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence is immutable';
END;
$$;

CREATE FUNCTION message_sequence_private.validate_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.message_seq_history OR NEW.message_seq IS NULL OR NEW.message_seq <= 0 THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'published message requires a positive sequence';
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION message_sequence_private.assign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM message_sequence_private.lock_target(NEW.workspace_id, NEW.channel_id, NEW.dm_conversation_id);
    -- The FK checks run after the trigger. Acquire their row locks before the counter.
    PERFORM id FROM chat.messages
    WHERE id IN (NEW.parent_message_id, NEW.forwarded_from_message_id, NEW.referenced_message_id)
    ORDER BY id FOR KEY SHARE;

    INSERT INTO message_sequence_private.counters AS counter (workspace_id, channel_id, dm_conversation_id, last_seq)
    VALUES (NEW.workspace_id, NEW.channel_id, NEW.dm_conversation_id, 1)
    ON CONFLICT (workspace_id, channel_id, dm_conversation_id)
    DO UPDATE SET last_seq = counter.last_seq + 1
    RETURNING last_seq INTO NEW.message_seq;
    RETURN NEW;
END;
$$;

CREATE FUNCTION message_sequence_private.indexes_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
    -- The exact definitions of 000079: an index pre-built by hand under the same
    -- name (which IF NOT EXISTS accepts) must also have the same shape.
    SELECT 2 = count(*) FROM pg_index
    WHERE indrelid = 'chat.messages'::regclass AND indisvalid AND indisready
      AND pg_get_indexdef(indexrelid) IN (
        'CREATE UNIQUE INDEX messages_channel_sequence_uidx ON chat.messages USING btree (workspace_id, channel_id, message_seq) WHERE ((channel_id IS NOT NULL) AND (message_seq IS NOT NULL))',
        'CREATE UNIQUE INDEX messages_dm_sequence_uidx ON chat.messages USING btree (workspace_id, dm_conversation_id, message_seq) WHERE ((dm_conversation_id IS NOT NULL) AND (message_seq IS NOT NULL))')
$$;

-- Definitions survive a logical dump; catalog identities deliberately do not.
CREATE FUNCTION message_sequence_private.controls(p_identity boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_object_agg(key, CASE WHEN p_identity THEN identity ELSE definition END)
    FROM (
        SELECT 'trigger:' || tgname AS key, jsonb_build_array(oid, xmin::text) AS identity,
               jsonb_build_array(pg_get_triggerdef(oid), tgenabled) AS definition
        FROM pg_trigger WHERE tgrelid = 'chat.messages'::regclass
          AND tgname IN ('message_sequence_00_guard', 'message_sequence_assign', 'message_sequence_validate')
        UNION ALL
        SELECT 'constraint:' || conname, jsonb_build_array(oid, xmin::text),
               jsonb_build_array(pg_get_constraintdef(oid), convalidated)
        FROM pg_constraint WHERE conrelid = 'chat.messages'::regclass AND conname = 'messages_no_legacy_pending'
        UNION ALL
        SELECT 'function:' || oid::regprocedure::text, jsonb_build_array(oid, xmin::text),
               jsonb_build_array(pg_get_functiondef(oid), pg_get_userbyid(proowner))
        FROM pg_proc WHERE pronamespace = 'message_sequence_private'::regnamespace
        UNION ALL
        SELECT 'index:' || relname, jsonb_build_array(indexrelid),
               jsonb_build_array(pg_get_indexdef(indexrelid), indisready, indisvalid)
        FROM pg_index JOIN pg_class ON oid = indexrelid
        WHERE indrelid = 'chat.messages'::regclass
          AND relname IN ('messages_channel_sequence_uidx', 'messages_dm_sequence_uidx')
          AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = indrelid AND tgname = 'message_sequence_validate')
        UNION ALL
        SELECT 'column:message_seq_history', jsonb_build_array(attrelid, attnum),
               jsonb_build_array(pg_get_expr(adbin, adrelid), attnotnull, atttypid::regtype::text)
        FROM pg_attribute LEFT JOIN pg_attrdef ON (adrelid, adnum) = (attrelid, attnum)
        WHERE attrelid = 'chat.messages'::regclass AND attname = 'message_seq_history' AND NOT attisdropped
    ) AS objects
$$;

-- 'expanded' (never activated), 'active' (activated and every piece in place) or
-- 'inconsistent' (anything else). Nothing here repairs: an inconsistency is a
-- reviewed recovery, because rows written meanwhile carry no sequence.
CREATE FUNCTION message_sequence_private.activation_state() RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
    WITH facts AS (
        SELECT
            EXISTS (SELECT 1 FROM message_sequence_private.activation) AS recorded,
            EXISTS (SELECT 1 FROM message_sequence_private.activation
                    WHERE database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
                      AND system_identifier = (SELECT system_identifier FROM pg_control_system())
                      AND control_identities = message_sequence_private.controls(true)
                      AND control_definitions = message_sequence_private.controls(false)) AS sealed,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'chat.messages'::regclass
                    AND tgname = 'message_sequence_assign' AND tgenabled = 'O'
                    AND tgfoid = 'message_sequence_private.assign()'::regprocedure) AS assigning,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'chat.messages'::regclass
                    AND tgname = 'message_sequence_00_guard' AND tgnargs = 1
                    AND tgargs = convert_to('fenced', 'UTF8') || '\x00'::bytea) AS fenced,
            EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'chat.messages'::regclass
                    AND conname = 'messages_no_legacy_pending' AND contype = 'c') AS constrained,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'chat.messages'::regclass
                    AND tgname = 'message_sequence_validate') AS validating,
            EXISTS (SELECT 1 FROM message_sequence_private.counters WHERE last_seq > 0) AS published
    )
    SELECT CASE
        WHEN recorded AND sealed AND assigning AND fenced AND constrained AND validating
             AND message_sequence_private.indexes_ready() THEN 'active'
        WHEN NOT (recorded OR assigning OR fenced OR constrained OR validating OR published)
         AND EXISTS (SELECT 1 FROM message_sequence_private.installation
                     WHERE control_definitions = message_sequence_private.controls(false)) THEN 'expanded'
        ELSE 'inconsistent'
    END FROM facts
$$;

-- One batch of history, numbered downwards from -1 in (created_at, id) order. The
-- caller owns the transaction: the advisory lock and the checkpoint commit together.
CREATE FUNCTION message_sequence_private.backfill_batch(p_workspace uuid, p_channel uuid, p_dm uuid, p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    first_seq bigint;
    before_at timestamptz;
    before_id uuid;
    ids uuid[];
    processed integer;
BEGIN
    IF p_workspace IS NULL OR (p_channel IS NULL) = (p_dm IS NULL) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 2000 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid message sequence backfill arguments';
    END IF;
    IF NOT pg_try_advisory_xact_lock(1216, 1) THEN
        RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'another message sequence backfill batch is running';
    END IF;
    LOCK TABLE chat.messages IN ROW EXCLUSIVE MODE;
    IF message_sequence_private.activation_state() <> 'active' OR NOT message_sequence_private.indexes_ready() THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence is not active and consistent';
    END IF;
    PERFORM message_sequence_private.lock_target(p_workspace, p_channel, p_dm);

    SELECT next_history_seq, history_before_at, history_before_id INTO first_seq, before_at, before_id
    FROM message_sequence_private.counters
    WHERE workspace_id = p_workspace
      AND channel_id IS NOT DISTINCT FROM p_channel AND dm_conversation_id IS NOT DISTINCT FROM p_dm;
    first_seq := coalesce(first_seq, -1);

    -- One static query per target kind, so each is served backwards by its listing
    -- index (workspace_id, target, created_at, id) without sorting the conversation.
    IF p_channel IS NOT NULL THEN
        SELECT array_agg(id ORDER BY created_at DESC, id DESC) INTO ids FROM (
            SELECT id, created_at FROM chat.messages
            WHERE workspace_id = p_workspace AND channel_id = p_channel
              AND (before_id IS NULL OR (created_at, id) < (before_at, before_id))
              AND message_seq_history AND message_seq IS NULL AND status IN ('active', 'deleted')
            ORDER BY created_at DESC, id DESC LIMIT p_limit FOR NO KEY UPDATE
        ) AS batch;
    ELSE
        SELECT array_agg(id ORDER BY created_at DESC, id DESC) INTO ids FROM (
            SELECT id, created_at FROM chat.messages
            WHERE workspace_id = p_workspace AND dm_conversation_id = p_dm
              AND (before_id IS NULL OR (created_at, id) < (before_at, before_id))
              AND message_seq_history AND message_seq IS NULL AND status IN ('active', 'deleted')
            ORDER BY created_at DESC, id DESC LIMIT p_limit FOR NO KEY UPDATE
        ) AS batch;
    END IF;
    processed := coalesce(cardinality(ids), 0);
    IF processed = 0 THEN
        RETURN 0;
    END IF;

    UPDATE chat.messages AS message SET message_seq = first_seq - (batch.position - 1)
    FROM unnest(ids) WITH ORDINALITY AS batch(id, position)
    WHERE message.id = batch.id;
    SELECT created_at INTO before_at FROM chat.messages WHERE id = ids[processed];

    INSERT INTO message_sequence_private.counters
        (workspace_id, channel_id, dm_conversation_id, next_history_seq, history_before_at, history_before_id)
    VALUES (p_workspace, p_channel, p_dm, first_seq - processed, before_at, ids[processed])
    ON CONFLICT (workspace_id, channel_id, dm_conversation_id)
    DO UPDATE SET next_history_seq = EXCLUDED.next_history_seq,
        history_before_at = EXCLUDED.history_before_at, history_before_id = EXCLUDED.history_before_id;
    RETURN processed;
END;
$$;

CREATE FUNCTION message_sequence_private.restrict_runtime() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE writable text;
BEGIN
    IF to_regrole('nchat_app') IS NULL THEN RETURN; END IF;
    SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) INTO writable
    FROM pg_attribute WHERE attrelid = 'chat.messages'::regclass
      AND attnum > 0 AND NOT attisdropped AND attname NOT IN ('message_seq', 'message_seq_history');
    REVOKE ALL ON SCHEMA message_sequence_private FROM PUBLIC, nchat_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA message_sequence_private FROM PUBLIC, nchat_app;
    IF EXISTS (
        SELECT 1 FROM pg_proc WHERE pronamespace = 'message_sequence_private'::regnamespace
          AND (has_function_privilege('public', oid, 'EXECUTE') OR has_function_privilege('nchat_app', oid, 'EXECUTE'))
    ) THEN
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA message_sequence_private FROM PUBLIC, nchat_app;
    END IF;
    REVOKE INSERT, UPDATE, TRUNCATE, TRIGGER ON chat.messages FROM PUBLIC, nchat_app;
    REVOKE INSERT (message_seq, message_seq_history), UPDATE (message_seq, message_seq_history) ON chat.messages FROM PUBLIC, nchat_app;
    EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON chat.messages TO nchat_app', writable, writable);
END;
$$;

-- Ownership: the migrator owns the private schema, its objects and chat.messages,
-- and the runtime cannot become it.
CREATE FUNCTION message_sequence_private.verify_ownership(p_app regrole, p_owner regrole) RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF pg_has_role(p_app, p_owner, 'MEMBER')
       OR NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'message_sequence_private' AND nspowner = p_owner)
       OR EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'message_sequence_private'::regnamespace AND relowner <> p_owner)
       OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'chat.messages'::regclass AND relowner = p_owner)
       OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'message_sequence_private'::regnamespace AND proowner <> p_owner) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence ownership is unsafe';
    END IF;
END;
$$;

-- Privileges: neither the runtime nor any role it can SET, or grant itself,
-- reaches the private schema, the sequence column or trigger creation.
CREATE FUNCTION message_sequence_private.verify_privileges(p_app regrole) RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_roles AS principal
        WHERE (principal.oid = p_app OR pg_has_role(p_app, principal.oid, 'SET') OR pg_has_role(p_app, principal.oid, 'MEMBER WITH ADMIN OPTION'))
          AND (
              rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication
              OR has_parameter_privilege(principal.oid, 'session_replication_role', 'SET, ALTER SYSTEM')
              OR has_schema_privilege(principal.oid, 'message_sequence_private', 'USAGE, CREATE')
              OR has_table_privilege(principal.oid, 'chat.messages', 'TRIGGER, TRUNCATE')
              OR has_schema_privilege(principal.oid, 'chat', 'CREATE')
              OR has_column_privilege(principal.oid, 'chat.messages', 'message_seq', 'INSERT, UPDATE')
              OR has_column_privilege(principal.oid, 'chat.messages', 'message_seq_history', 'INSERT, UPDATE')
              OR EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'message_sequence_private'::regnamespace
                         AND (has_table_privilege(principal.oid, oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                              OR has_any_column_privilege(principal.oid, oid, 'SELECT, INSERT, UPDATE, REFERENCES')))
              OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'message_sequence_private'::regnamespace
                         AND has_function_privilege(principal.oid, oid, 'EXECUTE'))
          )
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence runtime grants are unsafe';
    END IF;
    IF NOT has_column_privilege(p_app, 'chat.messages', 'body_text', 'INSERT')
       OR NOT has_column_privilege(p_app, 'chat.messages', 'body_text', 'UPDATE')
       OR NOT has_table_privilege(p_app, 'chat.messages', 'SELECT') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence runtime lost its message grants';
    END IF;
END;
$$;

CREATE FUNCTION message_sequence_private.verify_data() RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM (
            SELECT workspace_id, channel_id, dm_conversation_id, min(message_seq) AS first_seq, max(message_seq) AS last_seq,
                   bool_or(status = 'pending_link_scan'
                        OR (message_seq_history AND message_seq > 0)
                        OR (NOT message_seq_history AND (message_seq IS NULL OR message_seq <= 0))) AS invalid
            FROM chat.messages GROUP BY workspace_id, channel_id, dm_conversation_id
        ) AS m
        LEFT JOIN message_sequence_private.counters AS c
          ON m.workspace_id = c.workspace_id
         AND m.channel_id IS NOT DISTINCT FROM c.channel_id
         AND m.dm_conversation_id IS NOT DISTINCT FROM c.dm_conversation_id
        WHERE m.invalid OR (m.last_seq IS NOT NULL AND
            (c.workspace_id IS NULL OR m.last_seq > c.last_seq OR m.first_seq <= c.next_history_seq))
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence data or counters are inconsistent';
    END IF;
END;
$$;

-- Readiness and integrity: the guard and functions are the reviewed ones, and the
-- activation state is not inconsistent. The unique indexes are checked only once
-- activated: before that, migration 000079 may not have run yet.
CREATE FUNCTION message_sequence_private.verify_readiness() RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    state constant text := message_sequence_private.activation_state();
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgrelid = 'chat.messages'::regclass AND tgname = 'message_sequence_00_guard'
          AND tgenabled = 'O' AND tgfoid = 'message_sequence_private.guard()'::regprocedure
    ) OR 2 <> (
        SELECT count(*) FROM pg_proc
        WHERE oid IN ('message_sequence_private.guard()'::regprocedure, 'message_sequence_private.assign()'::regprocedure)
          AND prosecdef = (proname = 'assign') AND 'search_path=pg_catalog, pg_temp' = ANY(proconfig)
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence guard or functions were altered';
    END IF;
    IF state = 'inconsistent' THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = 'message sequence activation is inconsistent; follow the reviewed recovery procedure';
    END IF;
    IF state = 'active' THEN
        PERFORM message_sequence_private.verify_data();
    END IF;
END;
$$;

CREATE FUNCTION message_sequence_private.verify_runtime() RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    app constant regrole := to_regrole('nchat_app');
    owner constant regrole := to_regrole('nchat_migrator');
BEGIN
    IF app IS NULL OR owner IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence roles are missing';
    END IF;
    PERFORM message_sequence_private.verify_ownership(app, owner);
    PERFORM message_sequence_private.verify_privileges(app);
    PERFORM message_sequence_private.verify_readiness();
END;
$$;

-- The operator's explicit activation (scripts/db/activate-message-seq.sql), in the
-- caller's transaction. Returns 'activated' or 'already active'; refuses anything
-- else, and never repairs an inconsistent state.
CREATE FUNCTION message_sequence_private.activate(p_approval_ref text, p_writer_releases text, p_origin text DEFAULT 'psql') RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    LOCK TABLE chat.messages IN ACCESS EXCLUSIVE MODE;
    IF message_sequence_private.activation_state() = 'active' THEN
        PERFORM message_sequence_private.verify_runtime();
        RETURN 'already active';
    END IF;
    IF message_sequence_private.activation_state() <> 'expanded' THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = 'message sequence activation is inconsistent; reactivation needs the reviewed recovery procedure';
    END IF;
    IF NOT message_sequence_private.indexes_ready() THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence unique indexes are not valid';
    END IF;
    IF EXISTS (SELECT 1 FROM chat.messages WHERE status = 'pending_link_scan') THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'message sequence activation blocked by legacy pending messages';
    END IF;
    PERFORM message_sequence_private.verify_runtime();

    -- The expansion default already marks every pre-barrier row, including rows
    -- inserted since expansion. Changing it here leaves their stored value intact.
    ALTER TABLE chat.messages ALTER COLUMN message_seq_history SET DEFAULT false;
    ALTER TABLE chat.messages ADD CONSTRAINT messages_no_legacy_pending
        CHECK (status <> 'pending_link_scan') NOT VALID;
    CREATE OR REPLACE TRIGGER message_sequence_00_guard
    BEFORE INSERT OR UPDATE ON chat.messages
    FOR EACH ROW EXECUTE FUNCTION message_sequence_private.guard('fenced');
    CREATE TRIGGER message_sequence_assign
    BEFORE INSERT ON chat.messages FOR EACH ROW
    WHEN (NEW.status IN ('active', 'deleted') AND NEW.message_seq IS NULL)
    EXECUTE FUNCTION message_sequence_private.assign();
    CREATE TRIGGER message_sequence_validate
    AFTER INSERT ON chat.messages FOR EACH ROW
    EXECUTE FUNCTION message_sequence_private.validate_publication();

    INSERT INTO message_sequence_private.activation
        (activated_at, activation_origin, approval_ref, writer_releases, database_oid, system_identifier,
         control_definitions, control_identities)
    VALUES (clock_timestamp(), p_origin, p_approval_ref, p_writer_releases,
        (SELECT oid FROM pg_database WHERE datname = current_database()),
        (SELECT system_identifier FROM pg_control_system()),
        message_sequence_private.controls(false), message_sequence_private.controls(true));
    IF message_sequence_private.activation_state() <> 'active' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence activation controls were not sealed';
    END IF;
    RETURN 'activated';
END;
$$;

-- Stream a deterministic hash over sequence metadata without retaining the data
-- in memory or emitting message bodies. The source and destination use one snapshot.
-- The activation row binds the proof to its origin (system identifier and OID).
CREATE FUNCTION message_sequence_private.integrity_digest() RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC' AS $$
DECLARE
    row_data jsonb;
    accumulator bytea := sha256(convert_to('nchat/message-sequence/restore/v1', 'UTF8'));
BEGIN
    SELECT sha256(accumulator || convert_to(to_jsonb(a)::text, 'UTF8')) INTO STRICT accumulator
    FROM message_sequence_private.activation AS a;
    FOR row_data IN
        SELECT jsonb_build_array(id, workspace_id, channel_id, dm_conversation_id, created_at,
                                 status, message_seq_history, message_seq)
        FROM chat.messages ORDER BY id
    LOOP
        accumulator := sha256(accumulator || convert_to(row_data::text, 'UTF8'));
    END LOOP;
    FOR row_data IN
        SELECT to_jsonb(c) FROM message_sequence_private.counters AS c
        ORDER BY workspace_id, channel_id, dm_conversation_id
    LOOP
        accumulator := sha256(accumulator || convert_to(row_data::text, 'UTF8'));
    END LOOP;
    RETURN encode(accumulator, 'hex');
END;
$$;

CREATE FUNCTION message_sequence_private.backup_proof() RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF message_sequence_private.activation_state() <> 'active' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'backup proof requires active message sequence controls';
    END IF;
    PERFORM message_sequence_private.verify_runtime();
    RETURN message_sequence_private.integrity_digest();
END;
$$;

CREATE FUNCTION message_sequence_private.recover(p_kind text, p_approval_ref text, p_backup_proof text) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    assignment constant text := 'trigger:message_sequence_assign';
    source message_sequence_private.activation%ROWTYPE;
    destination oid := (SELECT oid FROM pg_database WHERE datname = current_database());
    destination_system bigint := (SELECT system_identifier FROM pg_control_system());
    current_identities jsonb;
BEGIN
    IF current_user <> 'nchat_migrator' OR p_approval_ref IS NULL OR p_approval_ref !~ '^[A-Za-z0-9#._:/-]{3,200}$' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'message sequence recovery requires migration owner and approval';
    END IF;
    LOCK TABLE chat.messages IN ACCESS EXCLUSIVE MODE;
    LOCK TABLE message_sequence_private.counters IN SHARE MODE;
    SELECT * INTO source FROM message_sequence_private.activation;
    current_identities := message_sequence_private.controls(true);
    IF NOT FOUND OR source.control_definitions IS DISTINCT FROM message_sequence_private.controls(false)
       OR NOT message_sequence_private.indexes_ready()
       OR NOT (CASE p_kind
           -- A database is (cluster, OID): another cluster may reuse the OID, and the
           -- original database never passes as its own restore.
           WHEN 'restore' THEN (source.system_identifier, source.database_oid) <> (destination_system, destination)
               AND NOT EXISTS (SELECT 1 FROM jsonb_each(source.control_identities) AS original(key, identity)
                               WHERE original.identity -> 0 = current_identities -> original.key -> 0)
           WHEN 'assignment' THEN (source.system_identifier, source.database_oid) = (destination_system, destination)
               AND source.control_identities - assignment = current_identities - assignment
               AND source.control_identities -> assignment <> current_identities -> assignment
           ELSE false
       END)
       OR p_backup_proof IS NULL OR p_backup_proof !~ '^[0-9a-f]{64}$'
       OR p_backup_proof <> message_sequence_private.integrity_digest() THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'message sequence recovery is missing verified integrity evidence';
    END IF;
    PERFORM message_sequence_private.verify_ownership('nchat_app', 'nchat_migrator');
    PERFORM message_sequence_private.verify_data();

    -- A no-ACL restore has no runtime grants yet. An assignment repair must
    -- already have safe grants. Check them before accepting either identity.
    IF p_kind = 'restore' THEN
        GRANT SELECT ON chat.messages TO nchat_app;
        PERFORM message_sequence_private.restrict_runtime();
    END IF;
    PERFORM message_sequence_private.verify_privileges('nchat_app');
    INSERT INTO message_sequence_private.recovery_audit (approval_ref, backup_proof, recovery_kind,
        source_database, restored_database, source_system_identifier, restored_system_identifier)
    VALUES (p_approval_ref, p_backup_proof, p_kind, source.database_oid, destination,
        source.system_identifier, destination_system);
    UPDATE message_sequence_private.activation
    SET database_oid = destination, system_identifier = destination_system, control_identities = message_sequence_private.controls(true);
    PERFORM message_sequence_private.verify_readiness();
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA message_sequence_private FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA message_sequence_private FROM PUBLIC;

CREATE TRIGGER message_sequence_00_guard
BEFORE INSERT OR UPDATE ON chat.messages
FOR EACH ROW EXECUTE FUNCTION message_sequence_private.guard();

INSERT INTO message_sequence_private.installation (control_definitions)
VALUES (message_sequence_private.controls(false));
SELECT message_sequence_private.restrict_runtime();

COMMIT;
