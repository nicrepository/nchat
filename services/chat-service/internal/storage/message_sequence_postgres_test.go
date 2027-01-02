package storage_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const (
	sequenceUp       = "000078_message_sequence.up.sql"
	sequenceDown     = "000078_message_sequence.down.sql"
	sequenceIndexUp  = "000079_message_sequence_indexes.up.sql"
	sequenceIndexDn  = "000079_message_sequence_indexes.down.sql"
	sequenceW        = "02000000-0000-0000-0000-000000000001"
	sequenceC        = "02000000-0000-0000-0000-000000000002"
	sequenceD        = "02000000-0000-0000-0000-000000000003"
	sequenceUser     = "02000000-0000-0000-0000-000000000004"
	sequenceDM       = "02000000-0000-0000-0000-000000000005"
	sequenceW2       = "02000000-0000-0000-0000-000000000006"
	sequenceC2       = "02000000-0000-0000-0000-000000000007"
	sequenceUser2    = "02000000-0000-0000-0000-000000000008"
	sequenceApproval = "#1216-test"
	sequenceSend     = `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id,body_text,status,created_at)
		VALUES($1,$2,$3,$4,'fixture',$5,$6) RETURNING message_seq`
)

var sequenceReleases = "blue=" + strings.Repeat("a", 40) + ":" + strings.Repeat("c", 64) +
	",green=" + strings.Repeat("b", 40) + ":" + strings.Repeat("d", 64)

func sequenceID(n int) string {
	return fmt.Sprintf("02000000-0000-0000-0001-%012d", n)
}

// sequenceScript inlines \ir includes and drops the other psql meta-commands. The
// tests bind every psql variable, so the \else branch of a \if :{?var} -- the
// refusal when one is missing -- is dropped too.
func sequenceScript(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(migrationsRoot(t), "..", "scripts", "db", name)
	body, err := os.ReadFile(path) //nolint:gosec // Names are checked-in SQL scripts.
	if err != nil {
		t.Fatal(err)
	}
	var sql strings.Builder
	missingBranch := false
	for _, line := range strings.Split(string(body), "\n") {
		trimmed := strings.TrimSpace(line)
		switch {
		case trimmed == "\\else" || trimmed == "\\endif":
			missingBranch = trimmed == "\\else"
		case missingBranch, strings.HasPrefix(trimmed, "\\") && !strings.HasPrefix(trimmed, "\\ir "):
		case strings.HasPrefix(trimmed, "\\ir "):
			sql.WriteString(sequenceScript(t, strings.TrimSpace(strings.TrimPrefix(trimmed, "\\ir "))))
		default:
			sql.WriteString(line)
		}
		sql.WriteByte('\n')
	}
	return sql.String()
}

// sequenceActivation is the operator's activation script with its psql variables bound.
func sequenceActivation(t *testing.T) string {
	t.Helper()
	return strings.NewReplacer(
		":'approval_ref'", "'"+sequenceApproval+"'",
		":'writer_releases'", "'"+sequenceReleases+"'",
		":'activation_origin'", "'psql'",
	).Replace(sequenceScript(t, "activate-message-seq.sql"))
}

func sequenceExec(t *testing.T, conn *pgx.Conn, sql string, args ...any) {
	t.Helper()
	if _, err := conn.Exec(t.Context(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func sequenceScalar[T comparable](t *testing.T, conn *pgx.Conn, sql string, want T, args ...any) {
	t.Helper()
	var got T
	if err := conn.QueryRow(t.Context(), sql, args...).Scan(&got); err != nil || got != want {
		t.Fatalf("query %s: got %v, want %v, error %v", sql, got, want, err)
	}
}

// sequenceError fails the test unless err carries SQLSTATE code.
func sequenceError(t *testing.T, err error, code string) {
	t.Helper()
	sequenceRejection(t, err, code)
}

// sequenceRejection is sequenceError for the cases that also assert what the
// rejection reveals: it returns the server's message and detail.
func sequenceRejection(t *testing.T, err error, code string) (message, detail string) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != code {
		t.Fatalf("expected SQLSTATE %s, got %v", code, err)
	}
	return pgErr.Message, pgErr.Detail
}

func sequenceConnection(t *testing.T, dsn, role string) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	if role != "" {
		sequenceExec(t, conn, "SET ROLE "+role)
	}
	sequenceExec(t, conn, "SET statement_timeout = '15s'")
	return conn
}

func sequencePool(t *testing.T, dsn string) *pgxpool.Pool {
	t.Helper()
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "SET ROLE nchat_app")
		return err
	}
	pool, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func sequenceSetup(t *testing.T) (string, *pgx.Conn) {
	t.Helper()
	dsn := os.Getenv("MESSAGE_SEQ_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MESSAGE_SEQ_TEST_DATABASE_URL is not set")
	}
	admin := sequenceConnection(t, dsn, "")
	sequenceScalar(t, admin, "SELECT current_database()::text", "message_sequence_test")
	sequenceExec(t, admin, `
		DO $$ BEGIN
		  IF to_regrole('nchat_migrator') IS NULL THEN CREATE ROLE nchat_migrator NOSUPERUSER NOCREATEROLE; END IF;
		  IF to_regrole('nchat_app') IS NULL THEN CREATE ROLE nchat_app NOSUPERUSER NOCREATEROLE; END IF;
		END $$;
		GRANT CREATE ON DATABASE message_sequence_test TO nchat_migrator;
		DROP SCHEMA IF EXISTS message_sequence_private, chat, auth, files CASCADE;
	`)
	owner := sequenceConnection(t, dsn, "nchat_migrator")
	sequenceExec(t, owner, `
		CREATE SCHEMA auth;
		CREATE SCHEMA files;
		CREATE TABLE auth.users(
		  id uuid PRIMARY KEY,email text NOT NULL DEFAULT '',display_name text NOT NULL DEFAULT '',
		  full_name text,avatar_url text,status text NOT NULL DEFAULT 'active',deleted_at timestamptz,anonymized_at timestamptz);
		CREATE TABLE auth.user_sessions(
		  id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
		  revoked_at timestamptz,idle_expires_at timestamptz NOT NULL DEFAULT 'infinity',absolute_expires_at timestamptz);
		CREATE TABLE auth.admin_audit_events(
		  id bigserial PRIMARY KEY,occurred_at timestamptz NOT NULL DEFAULT now(),actor_user_id uuid,
		  action text NOT NULL,resource text,result text NOT NULL,metadata jsonb NOT NULL DEFAULT '{}');
	`)
	// The baseline is every chat migration before 000078; sequenceMigrateUp
	// applies 000078, 000079 and everything after them, in deployment order.
	legacy, _ := sequenceMigrations(t)
	sequenceExec(t, owner, legacy)
	sequenceExec(t, owner, readFilesMigrations(t))
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceSeed(t, owner)
	return dsn, owner
}

// The send path reads files.attachments, so the fixture carries that domain too.
func readFilesMigrations(t *testing.T) string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(migrationsRoot(t), "files", "*.up.sql"))
	if err != nil || len(paths) == 0 {
		t.Fatalf("list files migrations: %v", err)
	}
	var sql strings.Builder
	for _, path := range paths {
		body, err := os.ReadFile(path) //nolint:gosec // Glob is restricted to the repository migration directory.
		if err != nil {
			t.Fatal(err)
		}
		sql.Write(body)
	}
	return sql.String()
}

func sequenceSeed(t *testing.T, owner *pgx.Conn) {
	t.Helper()
	sequenceExec(t, owner, fmt.Sprintf(`
		BEGIN;
		INSERT INTO auth.users(id,display_name) VALUES('%[1]s','One'),('%[8]s','Two');
		INSERT INTO chat.workspaces(id,slug,name) VALUES('%[2]s','seq','Seq'),('%[6]s','other','Other');
		INSERT INTO chat.channels(id,workspace_id,slug,display_name,type,is_general) VALUES
		 ('%[3]s','%[2]s','general','General','public',true),
		 ('%[4]s','%[2]s','other','Other','public',false),
		 ('%[7]s','%[6]s','general','General','public',true);
		INSERT INTO chat.workspace_members(workspace_id,user_id,role) VALUES
		 ('%[2]s','%[1]s','admin'),('%[6]s','%[1]s','member'),('%[2]s','%[8]s','member');
		INSERT INTO chat.channel_members(channel_id,user_id) VALUES('%[3]s','%[1]s'),('%[4]s','%[1]s')
		 ON CONFLICT DO NOTHING;
		INSERT INTO chat.dm_conversations(id,workspace_id,type,title,created_by) VALUES('%[5]s','%[2]s','group','Group','%[1]s');
		INSERT INTO chat.dm_members(conversation_id,user_id,joined_at) VALUES('%[5]s','%[1]s','2020-01-02'),('%[5]s','%[8]s','2020-01-01');
		COMMIT;
	`, sequenceUser, sequenceW, sequenceC, sequenceD, sequenceDM, sequenceW2, sequenceC2, sequenceUser2))
}

// sequenceMigrations splits the chat up migrations at 000078+000079: what comes
// before them, and them with everything after (such as 000080, #1217).
func sequenceMigrations(t *testing.T) (before, from string) {
	t.Helper()
	all, sequence := readAllChatUpMigrations(t), readChatMigration(t, sequenceUp)+readChatMigration(t, sequenceIndexUp)
	before, after, found := strings.Cut(all, sequence)
	if !found || strings.Contains(after, sequence) {
		t.Fatal("sequence test expects migrations 000078 and 000079 once, in a row")
	}
	return before, sequence + after
}

func sequenceMigrateUp(t *testing.T, owner *pgx.Conn) {
	t.Helper()
	_, from := sequenceMigrations(t)
	sequenceExec(t, owner, from)
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
}

func sequenceActivated(t *testing.T) (string, *pgx.Conn, *pgx.Conn) {
	t.Helper()
	dsn, owner := sequenceSetup(t)
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, sequenceActivation(t))
	return dsn, owner, sequenceConnection(t, dsn, "nchat_app")
}

func sequenceInsert(ctx context.Context, conn *pgx.Conn, n int, workspace, channel, status, created string) (*int64, error) {
	var seq *int64
	err := conn.QueryRow(ctx, sequenceSend, sequenceID(n), workspace, channel, sequenceUser, status, created).Scan(&seq)
	return seq, err
}

func sequenceExpectInsert(t *testing.T, conn *pgx.Conn, n int, workspace, channel string, want int64) {
	t.Helper()
	seq, err := sequenceInsert(t.Context(), conn, n, workspace, channel, "active", "2025-01-01T00:00:00Z")
	if err != nil || seq == nil || *seq != want {
		t.Fatalf("insert %d: want seq %d, got %v (%v)", n, want, seq, err)
	}
}

func sequenceInsertDM(t *testing.T, conn *pgx.Conn, n int, created string) {
	t.Helper()
	sequenceExec(t, conn, `INSERT INTO chat.messages(id,workspace_id,dm_conversation_id,sender_id,created_at)
		VALUES($1,$2,$3,$4,$5)`, sequenceID(n), sequenceW, sequenceDM, sequenceUser, created)
}

// sequenceWaitUntil polls a boolean query until it holds: the observable PostgreSQL
// state a step waits for, never a fixed sleep.
func sequenceWaitUntil(t *testing.T, monitor *pgx.Conn, what, sql string, args ...any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		var done bool
		if err := monitor.QueryRow(ctx, sql, args...).Scan(&done); err != nil {
			t.Fatalf("waiting for %s: %v", what, err)
		}
		if done {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("PostgreSQL never reached: %s", what)
		case <-tick.C:
		}
	}
}

func sequenceWaitForLock(t *testing.T, monitor, waiter, blocker *pgx.Conn) {
	t.Helper()
	sequenceWaitUntil(t, monitor, "waiter blocked by blocker", "SELECT $1::integer=ANY(pg_blocking_pids($2::integer))",
		blocker.PgConn().PID(), waiter.PgConn().PID())
}

func sequenceSeq(t *testing.T, conn *pgx.Conn, id string) int64 {
	t.Helper()
	var seq int64
	if err := conn.QueryRow(t.Context(), "SELECT message_seq FROM chat.messages WHERE id=$1", id).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

func TestMessageSequencePostgreSQL_Activation(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	sequenceMigrateUp(t, owner)
	// A migration run applies grants and verifies them; it never activates.
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "expanded")
	sequenceScalar(t, monitor, "SELECT count(*) FROM pg_trigger WHERE tgname='message_sequence_assign'", int64(0))

	sequenceExec(t, app, "BEGIN")
	seq, err := sequenceInsert(t.Context(), app, 1, sequenceW, sequenceC, "pending_link_scan", "2025-01-01T00:00:00Z")
	if err != nil || seq != nil {
		t.Fatalf("legacy insert: %v, %v", seq, err)
	}
	activate := sequenceActivation(t)
	result := make(chan error, 1)
	go func() { _, err := owner.Exec(t.Context(), activate); result <- err }()
	sequenceWaitForLock(t, monitor, owner, app)
	sequenceExec(t, app, "COMMIT")
	sequenceError(t, <-result, "23514")
	sequenceExec(t, owner, "ROLLBACK")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "expanded")

	sequenceExec(t, app, "BEGIN")
	sequenceExec(t, app, "UPDATE chat.messages SET status='deleted' WHERE id=$1", sequenceID(1))
	go func() { _, err := owner.Exec(t.Context(), activate); result <- err }()
	sequenceWaitForLock(t, monitor, owner, app)
	sequenceExec(t, app, "COMMIT")
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, owner, "SELECT approval_ref||' '||writer_releases FROM message_sequence_private.activation",
		sequenceApproval+" "+sequenceReleases)
	sequenceScalar(t, owner, "SELECT message_sequence_private.activate('#1216-again',$1)", "already active", sequenceReleases)
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceScalar(t, app, "SELECT message_seq IS NULL FROM chat.messages WHERE id=$1", true, sequenceID(1))
	sequenceExpectInsert(t, app, 2, sequenceW, sequenceC, 1)
	_, err = sequenceInsert(t.Context(), app, 3, sequenceW, sequenceC, "pending_link_scan", "2025-01-01T00:00:00Z")
	if _, detail := sequenceRejection(t, err, "23514"); detail != "" {
		t.Fatal("pending insert rejected with row details")
	}
	_, err = app.Exec(t.Context(), "UPDATE chat.messages SET status='pending_link_scan' WHERE id=$1", sequenceID(2))
	if _, detail := sequenceRejection(t, err, "23514"); detail != "" {
		t.Fatal("pending update rejected with row details")
	}
}

func TestMessageSequencePostgreSQL_ActivationPreconditions(t *testing.T) {
	_, owner := sequenceSetup(t)
	sequenceExec(t, owner, readChatMigration(t, sequenceUp))
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	const activate = "SELECT message_sequence_private.activate($1,$2)"
	// Expanded without 000079: no unique index, no activation.
	_, err := owner.Exec(t.Context(), activate, sequenceApproval, sequenceReleases)
	sequenceError(t, err, "55000")
	// A hand-built index under the expected name but another shape: 000079 skips
	// it (IF NOT EXISTS) and activation still refuses.
	sequenceExec(t, owner, "CREATE UNIQUE INDEX messages_channel_sequence_uidx ON chat.messages (workspace_id, channel_id, message_seq)")
	sequenceExec(t, owner, readChatMigration(t, sequenceIndexUp))
	_, err = owner.Exec(t.Context(), activate, sequenceApproval, sequenceReleases)
	sequenceError(t, err, "55000")
	sequenceExec(t, owner, "DROP INDEX chat.messages_channel_sequence_uidx")
	sequenceExec(t, owner, readChatMigration(t, sequenceIndexUp))
	for _, input := range [][2]string{{"", sequenceReleases}, {"x; DROP", sequenceReleases}, {sequenceApproval, "blue=main"}} {
		_, err := owner.Exec(t.Context(), activate, input[0], input[1])
		sequenceError(t, err, "23514")
	}
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "expanded")
	app := sequenceConnection(t, os.Getenv("MESSAGE_SEQ_TEST_DATABASE_URL"), "nchat_app")
	_, err = app.Exec(t.Context(), activate, sequenceApproval, sequenceReleases)
	sequenceError(t, err, "42501")
}

// After an interruption nothing reactivates or numbers the gap: the state is
// reported inconsistent until a reviewed recovery, and existing numbers stay.
func TestMessageSequencePostgreSQL_NoSilentReactivation(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	old := sequenceConnection(t, dsn, "nchat_app")
	sequenceMigrateUp(t, owner)
	_, err := sequenceInsert(t.Context(), app, 49, sequenceW, sequenceC, "active", "2099-01-01T00:00:00Z")
	if err != nil {
		t.Fatal(err)
	}
	sequenceExec(t, old, "BEGIN ISOLATION LEVEL REPEATABLE READ")
	sequenceScalar(t, old, "SELECT 1", 1)
	sequenceExec(t, owner, sequenceActivation(t))
	sequenceExpectInsert(t, app, 50, sequenceW, sequenceC, 1)
	sequenceExec(t, app, "UPDATE chat.messages SET body_text='edited', status='deleted' WHERE id=$1", sequenceID(49))
	sequenceScalar(t, app, "SELECT message_seq IS NULL AND message_seq_history FROM chat.messages WHERE id=$1", true, sequenceID(49))
	sequenceScalar(t, owner, "SELECT message_sequence_private.backfill_batch($1,$2,NULL,10)", 1, sequenceW, sequenceC)
	sequenceScalar(t, app, "SELECT message_seq FROM chat.messages WHERE id=$1", int64(-1), sequenceID(49))

	sequenceExec(t, owner, "DROP TRIGGER message_sequence_assign ON chat.messages")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
	for _, writer := range []*pgx.Conn{old, app} {
		_, err := sequenceInsert(t.Context(), writer, 51, sequenceW, sequenceC, "active", "2020-01-01T00:00:00Z")
		message, detail := sequenceRejection(t, err, "55000")
		if message != "published message requires a positive sequence" || detail != "" {
			t.Fatalf("unexpected publication rejection: %v", err)
		}
	}
	sequenceExec(t, old, "ROLLBACK")
	_, err = owner.Exec(t.Context(), sequenceScript(t, "grant-runtime.sql"))
	if message, _ := sequenceRejection(t, err, "55000"); !strings.Contains(message, "inconsistent") {
		t.Fatalf("grant verification: %v", err)
	}
	sequenceExec(t, owner, "ROLLBACK")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.activate($1,$2)", "#1216-retry", sequenceReleases)
	sequenceError(t, err, "55000")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.backfill_batch($1,$2,NULL,10)", sequenceW, sequenceC)
	sequenceError(t, err, "55000")
	sequenceScalar(t, owner, "SELECT count(*) FROM pg_trigger WHERE tgname='message_sequence_assign'", int64(0))

	// Even a hand-made trigger does not make the gap history.
	sequenceExec(t, owner, `CREATE TRIGGER message_sequence_assign BEFORE INSERT ON chat.messages FOR EACH ROW
		WHEN (NEW.status IN ('active', 'deleted') AND NEW.message_seq IS NULL)
		EXECUTE FUNCTION message_sequence_private.assign()`)
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.backfill_batch($1,$2,NULL,10)", sequenceW, sequenceC)
	sequenceError(t, err, "55000")
	sequenceScalar(t, app, "SELECT count(*) FROM chat.messages WHERE id=$1", int64(0), sequenceID(51))
	sequenceScalar(t, app, "SELECT message_seq FROM chat.messages WHERE id=$1", int64(1), sequenceID(50))
}

func TestMessageSequencePostgreSQL_ControlIntegrity(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	sequenceExpectInsert(t, app, 60, sequenceW, sequenceC, 1)
	sequenceScalar(t, owner, "SELECT activation_origin FROM message_sequence_private.activation", "psql")
	var proof string
	if err := owner.QueryRow(t.Context(), "SELECT message_sequence_private.backup_proof()").Scan(&proof); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"ALTER TABLE chat.messages DISABLE TRIGGER message_sequence_validate",
		"CREATE OR REPLACE TRIGGER message_sequence_validate AFTER INSERT ON chat.messages FOR EACH ROW EXECUTE FUNCTION message_sequence_private.validate_publication()",
		"ALTER FUNCTION message_sequence_private.validate_publication() RESET search_path",
		"SET session_replication_role = replica",
		"UPDATE chat.messages SET message_seq_history=true WHERE id=$1",
		"TRUNCATE chat.messages",
		"SELECT message_sequence_private.recover('restore','#1216-test',NULL)",
	} {
		var err error
		if strings.Contains(statement, "$1") {
			_, err = app.Exec(t.Context(), statement, sequenceID(60))
		} else {
			_, err = app.Exec(t.Context(), statement)
		}
		sequenceError(t, err, "42501")
	}
	// The guard, not only the column grant, keeps the history mark immutable: it
	// also binds roles that a broad grant would let through, the owner included.
	_, err := owner.Exec(t.Context(), "UPDATE chat.messages SET message_seq_history=true WHERE id=$1", sequenceID(60))
	sequenceError(t, err, "42501")
	for _, fault := range []string{
		"ALTER TABLE chat.messages DISABLE TRIGGER message_sequence_validate",
		"ALTER FUNCTION message_sequence_private.validate_publication() RESET search_path",
		"DROP TRIGGER message_sequence_validate ON chat.messages",
	} {
		sequenceExec(t, owner, "BEGIN")
		sequenceExec(t, owner, fault)
		sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
		_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.verify_readiness()")
		sequenceError(t, err, "55000")
		sequenceExec(t, owner, "ROLLBACK")
	}
	sequenceExec(t, owner, "ALTER FUNCTION message_sequence_private.validate_publication() RESET search_path")
	sequenceExec(t, owner, "ALTER FUNCTION message_sequence_private.validate_publication() SET search_path TO pg_catalog, pg_temp")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
	sequenceExec(t, owner, "DROP TRIGGER message_sequence_validate ON chat.messages")
	sequenceExec(t, owner, "CREATE TRIGGER message_sequence_validate AFTER INSERT ON chat.messages FOR EACH ROW EXECUTE FUNCTION message_sequence_private.validate_publication()")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.recover('restore',NULL,$1)", proof)
	sequenceError(t, err, "42501")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.recover('restore','#1216-test',NULL)")
	sequenceError(t, err, "55000")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.recover('restore','#1216-test',$1)", proof)
	sequenceError(t, err, "55000")
}

func TestMessageSequencePostgreSQL_AssignmentRecovery(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	sequenceExpectInsert(t, app, 64, sequenceW, sequenceC, 1)
	var proof string
	if err := owner.QueryRow(t.Context(), "SELECT message_sequence_private.backup_proof()").Scan(&proof); err != nil {
		t.Fatal(err)
	}
	const replacement = `DROP TRIGGER message_sequence_assign ON chat.messages;
		CREATE TRIGGER message_sequence_assign BEFORE INSERT ON chat.messages FOR EACH ROW
		WHEN (NEW.status IN ('active', 'deleted') AND NEW.message_seq IS NULL)
		EXECUTE FUNCTION message_sequence_private.assign()`
	sequenceExec(t, owner, replacement)
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
	_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.recover('assignment', '#1216-test', NULL)")
	sequenceError(t, err, "55000")
	sequenceExec(t, owner, "SELECT message_sequence_private.recover('assignment', '#1216-test', $1)", proof)
	sequenceScalar(t, owner, "SELECT recovery_kind FROM message_sequence_private.recovery_audit", "assignment")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "active")
	sequenceExpectInsert(t, app, 65, sequenceW, sequenceC, 2)

	sequenceExec(t, owner, replacement)
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.recover('assignment', '#1216-test', $1)", proof)
	sequenceError(t, err, "55000")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
}

// The activation seals (cluster, database): a forged origin breaks the seal and
// the proof, so neither recovery accepts it, even with a proof from this database.
func TestMessageSequencePostgreSQL_SystemIdentifier(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	sequenceExpectInsert(t, app, 66, sequenceW, sequenceC, 1)
	sequenceScalar(t, owner, `SELECT system_identifier = (SELECT system_identifier FROM pg_control_system())
		FROM message_sequence_private.activation`, true)
	var proof string
	if err := owner.QueryRow(t.Context(), "SELECT message_sequence_private.backup_proof()").Scan(&proof); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"restore", "assignment"} {
		sequenceExec(t, owner, "BEGIN")
		sequenceExec(t, owner, "UPDATE message_sequence_private.activation SET system_identifier = system_identifier + 1")
		sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "inconsistent")
		_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.recover($1, '#1216-test', $2)", kind, proof)
		sequenceError(t, err, "55000")
		sequenceExec(t, owner, "ROLLBACK")
	}
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "active")
	sequenceScalar(t, owner, "SELECT count(*) FROM message_sequence_private.recovery_audit", int64(0))
}

// Without EXECUTE on pg_control_system() nothing can seal, verify or recover:
// every control path fails closed, and publication keeps its sequence.
func TestMessageSequencePostgreSQL_ControlSystemPrivilege(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	sequenceMigrateUp(t, owner)
	admin := sequenceConnection(t, dsn, "")
	sequenceExec(t, admin, "REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC")
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC")
	})
	_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.activate($1,$2)", sequenceApproval, sequenceReleases)
	sequenceError(t, err, "42501")
	sequenceScalar(t, owner, "SELECT count(*) FROM message_sequence_private.activation", int64(0))
	sequenceExec(t, admin, "GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC")
	sequenceExec(t, owner, sequenceActivation(t))
	app := sequenceConnection(t, dsn, "nchat_app")
	var proof string
	if err := owner.QueryRow(t.Context(), "SELECT message_sequence_private.backup_proof()").Scan(&proof); err != nil {
		t.Fatal(err)
	}
	sequenceExec(t, admin, "REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC")
	for _, statement := range []string{
		"SELECT message_sequence_private.activation_state()",
		"SELECT message_sequence_private.backup_proof()",
		"SELECT message_sequence_private.recover('assignment', '#1216-test', '" + proof + "')",
	} {
		_, err := owner.Exec(t.Context(), statement)
		sequenceError(t, err, "42501")
	}
	sequenceExpectInsert(t, app, 67, sequenceW, sequenceC, 1)
}

func TestMessageSequencePostgreSQL_CounterIntegrity(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	sequenceExpectInsert(t, app, 63, sequenceW, sequenceC, 1)
	sequenceExec(t, owner, "UPDATE message_sequence_private.counters SET last_seq=0")
	_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.verify_readiness()")
	sequenceError(t, err, "55000")
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.backup_proof()")
	sequenceError(t, err, "55000")
}

func TestMessageSequencePostgreSQL_InvalidIndex(t *testing.T) {
	_, owner := sequenceSetup(t)
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, "DROP INDEX chat.messages_channel_sequence_uidx")
	sequenceExec(t, owner, "ALTER TABLE chat.messages DISABLE TRIGGER message_sequence_00_guard")
	for _, id := range []int{61, 62} {
		if _, err := sequenceInsert(t.Context(), owner, id, sequenceW, sequenceC, "active", "2020-01-01T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
	}
	sequenceExec(t, owner, "UPDATE chat.messages SET message_seq=1")
	_, err := owner.Exec(t.Context(), `CREATE UNIQUE INDEX CONCURRENTLY messages_channel_sequence_uidx
		ON chat.messages (workspace_id, channel_id, message_seq) WHERE channel_id IS NOT NULL AND message_seq IS NOT NULL`)
	sequenceError(t, err, "23505")
	sequenceExec(t, owner, "UPDATE chat.messages SET message_seq=NULL")
	sequenceExec(t, owner, "ALTER TABLE chat.messages ENABLE TRIGGER message_sequence_00_guard")
	sequenceScalar(t, owner, "SELECT indisvalid FROM pg_index WHERE indexrelid='chat.messages_channel_sequence_uidx'::regclass", false)
	_, err = owner.Exec(t.Context(), "SELECT message_sequence_private.activate($1,$2)", sequenceApproval, sequenceReleases)
	sequenceError(t, err, "55000")
}

func TestMessageSequencePostgreSQL_LegacyResolver(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	pool := sequencePool(t, dsn)
	sequenceExec(t, app, "BEGIN")
	sequenceExpectInsert(t, app, 6, sequenceW, sequenceC, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	summary, err := storage.NewPGXMessageStore(pool).ResolveDecidedMessages(ctx)
	if err != nil || summary.Total() != 0 {
		t.Fatalf("legacy resolver against the fence: %v, %v", summary, err)
	}
	sequenceExec(t, app, "COMMIT")
}

func TestMessageSequencePostgreSQL_CommitAndIdempotency(t *testing.T) {
	dsn, _, first := sequenceActivated(t)
	second := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	sequenceExec(t, first, "BEGIN")
	sequenceExpectInsert(t, first, 10, sequenceW, sequenceC, 1)
	type outcome struct {
		seq *int64
		err error
	}
	result := make(chan outcome, 1)
	go func() {
		seq, err := sequenceInsert(t.Context(), second, 11, sequenceW, sequenceC, "active", "2024-01-01T00:00:00Z")
		result <- outcome{seq, err}
	}()
	sequenceWaitForLock(t, monitor, second, first)
	sequenceScalar(t, monitor, "SELECT count(*) FROM chat.messages", int64(0))
	sequenceExec(t, first, "COMMIT")
	got := <-result
	if got.err != nil || got.seq == nil || *got.seq != 2 {
		t.Fatalf("second commit: %v (%v)", got.seq, got.err)
	}
	sequenceExpectInsert(t, first, 12, sequenceW, sequenceD, 1)
	sequenceExpectInsert(t, first, 13, sequenceW2, sequenceC2, 1)
	sequenceScalar(t, first, `INSERT INTO chat.messages(workspace_id,dm_conversation_id,sender_id)
		VALUES($1,$2,$3) RETURNING message_seq`, int64(1), sequenceW, sequenceDM, sequenceUser)
	_, err := sequenceInsert(t.Context(), first, 14, sequenceW, sequenceC2, "active", "2025-01-01T00:00:00Z")
	sequenceError(t, err, "23503")
	const retry = `INSERT INTO chat.messages(workspace_id,channel_id,sender_id,create_idempotency_key)
		VALUES($1,$2,$3,'seq-retry') ON CONFLICT DO NOTHING`
	sequenceExec(t, first, retry, sequenceW, sequenceC, sequenceUser)
	sequenceExec(t, first, retry, sequenceW, sequenceC, sequenceUser)
	sequenceScalar(t, first, "SELECT count(*) FROM chat.messages WHERE create_idempotency_key='seq-retry'", int64(1))
	sequenceExec(t, first, "BEGIN")
	sequenceExpectInsert(t, first, 15, sequenceW, sequenceC, 5)
	sequenceExec(t, first, "ROLLBACK")
	sequenceExpectInsert(t, second, 16, sequenceW, sequenceC, 5)
}

// A replayed forward returns the message it created, with its sequence; the
// replay consumed a number, so the next message shows the documented gap.
func TestMessageSequencePostgreSQL_ForwardReplay(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := storage.NewPGXMessageStore(sequencePool(t, dsn))
	sequenceExpectInsert(t, app, 60, sequenceW, sequenceC, 1)
	input := storage.ForwardChannelMessageInput{
		WorkspaceID: sequenceW, DestinationChannelID: sequenceD, ActorID: sequenceUser,
		SourceMessageID: sequenceID(60), IdempotencyKey: "forward-1216", BodyText: "fixture",
		BodyFormat: domain.MessageBodyFormatV3,
	}
	first, err := store.ForwardChannelMessage(t.Context(), input)
	if err != nil || first.Replayed {
		t.Fatalf("forward: %+v, %v", first, err)
	}
	replay, err := store.ForwardChannelMessage(t.Context(), input)
	if err != nil || !replay.Replayed || replay.Message.ID != first.Message.ID {
		t.Fatalf("replay: %+v, %v", replay, err)
	}
	sequenceScalar(t, app, "SELECT count(*) FROM chat.messages WHERE channel_id=$1", int64(1), sequenceD)
	if got := sequenceSeq(t, app, first.Message.ID); got != 1 {
		t.Fatalf("forwarded seq %d", got)
	}
	sequenceExpectInsert(t, app, 61, sequenceW, sequenceD, 3)
}

func TestMessageSequencePostgreSQL_ActivationLockTimeout(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	sequenceMigrateUp(t, owner)
	reader := sequenceConnection(t, dsn, "nchat_app")
	sequenceExec(t, reader, "BEGIN; SELECT count(*) FROM chat.messages")
	activate := sequenceActivation(t)
	_, err := owner.Exec(t.Context(), activate)
	sequenceError(t, err, "55P03")
	sequenceExec(t, owner, "ROLLBACK")
	sequenceExec(t, reader, "COMMIT")
	sequenceScalar(t, owner, "SELECT message_sequence_private.activation_state()", "expanded")
	sequenceExec(t, owner, activate)
	sequenceExpectInsert(t, reader, 17, sequenceW, sequenceC, 1)
}

func TestMessageSequencePostgreSQL_GrantsAndDown(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	sequenceExpectInsert(t, app, 20, sequenceW, sequenceC, 1)
	sequenceExec(t, owner, "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth, chat, files TO nchat_app")
	_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.verify_runtime()")
	sequenceError(t, err, "42501")
	denied := []string{
		"UPDATE message_sequence_private.counters SET last_seq=999",
		"DELETE FROM message_sequence_private.activation",
		"SELECT message_sequence_private.assign()",
		"SELECT message_sequence_private.activate('#1216-app','blue=" + strings.Repeat("c", 40) + "')",
		"UPDATE chat.messages SET message_seq=999",
		"UPDATE chat.messages SET message_seq=NULL",
		"UPDATE chat.messages SET channel_id='" + sequenceD + "'",
		"INSERT INTO chat.messages(workspace_id,channel_id,sender_id,message_seq) VALUES('" + sequenceW + "','" + sequenceC + "','" + sequenceUser + "',5)",
		"ALTER TABLE chat.messages DISABLE TRIGGER message_sequence_assign",
		"SET session_replication_role = replica",
	}
	for _, sql := range denied {
		_, err := app.Exec(t.Context(), sql)
		sequenceError(t, err, "42501")
	}
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceExec(t, app, "UPDATE chat.messages SET status='deleted',body_text='edited'")
	sequenceScalar(t, app, "SELECT message_seq FROM chat.messages", int64(1))
	// The runbook's order: newer chat migrations (000089, 000088, 000087, 000086, 000085, 000084, 000083, 000082, 000081, 000080) go down first.
	sequenceExec(t, owner, readChatMigration(t, exposureGateDown))
	sequenceExec(t, owner, readChatMigration(t, "000088_message_exposure_removal.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000087_read_receipt_policy.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000086_message_exposure.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000085_scheduled_message_extras.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000084_conversation_unread_seq.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000083_unread_mention_index.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000082_scheduled_messages.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000081_conversation_read_unread_epoch.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, "000080_conversation_read_seq.down.sql"))
	sequenceExec(t, owner, readChatMigration(t, sequenceIndexDn))
	sequenceExec(t, owner, readChatMigration(t, sequenceDown))
	sequenceScalar(t, owner, "SELECT to_regnamespace('message_sequence_private') IS NULL", true)
	sequenceScalar(t, owner, "SELECT count(*) FROM pg_attribute WHERE attrelid='chat.messages'::regclass AND cardinality(attacl)>0", int64(0))
	sequenceExec(t, owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceExec(t, app, "UPDATE chat.messages SET status='active'")
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, sequenceActivation(t))
	sequenceScalar(t, app, "SELECT message_seq IS NULL FROM chat.messages", true)
	sequenceExpectInsert(t, app, 21, sequenceW, sequenceC, 1)
}

// Privileges reachable indirectly -- a role the runtime may SET, or administer and
// so grant itself -- count as the runtime's own.
func TestMessageSequencePostgreSQL_IndirectPrivileges(t *testing.T) {
	dsn, owner, _ := sequenceActivated(t)
	admin := sequenceConnection(t, dsn, "")
	sequenceExec(t, admin, `
		CREATE ROLE message_sequence_acl_test NOLOGIN;
		GRANT UPDATE (message_seq) ON chat.messages TO message_sequence_acl_test;
	`)
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), `
			REVOKE message_sequence_acl_test FROM nchat_app;
			REVOKE UPDATE (message_seq) ON chat.messages FROM message_sequence_acl_test;
			DROP ROLE message_sequence_acl_test;
		`)
	})
	for _, grant := range []string{"WITH INHERIT FALSE, SET TRUE", "WITH INHERIT FALSE, SET FALSE, ADMIN TRUE"} {
		sequenceExec(t, admin, "GRANT message_sequence_acl_test TO nchat_app "+grant)
		sequenceScalar(t, owner, "SELECT has_column_privilege('nchat_app','chat.messages','message_seq','UPDATE')", false)
		_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.verify_runtime()")
		sequenceError(t, err, "42501")
		sequenceExec(t, admin, "REVOKE message_sequence_acl_test FROM nchat_app")
	}
	sequenceExec(t, owner, "SELECT message_sequence_private.verify_runtime()")
}

// BEFORE ROW triggers fire by name. The guard rejects an explicit sequence, so it
// precedes assignment; every later trigger must leave the sequence, the status
// and the identity as the guard saw them.
func TestMessageSequencePostgreSQL_TriggerOrder(t *testing.T) {
	_, owner, _ := sequenceActivated(t)
	sequenceScalar(t, owner, `SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") FROM pg_trigger
		WHERE tgrelid='chat.messages'::regclass AND NOT tgisinternal AND tgtype & 3 = 3`,
		"message_sequence_00_guard,message_sequence_assign,messages_invalidate_legacy_link_projection,messages_search_vector_sync")
	sequenceScalar(t, owner, `SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
		WHERE t.tgrelid='chat.messages'::regclass AND NOT t.tgisinternal AND t.tgtype & 3 = 3
		  AND t.tgname COLLATE "C" > 'message_sequence_assign'
		  AND p.prosrc ~* 'NEW\.(message_seq|status|id|workspace_id|channel_id|dm_conversation_id|created_at)\s*:='`, int64(0))
}

func TestMessageSequencePostgreSQL_Backfill(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	// created_at order differs from id order, and two rows share a timestamp.
	for n, row := range [][2]string{{"active", "2025-01-03"}, {"deleted", "2025-01-01"}, {"active", "2025-01-02"}, {"active", "2025-01-01"}} {
		sequenceExec(t, app, `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id,status,created_at)
			VALUES($1,$2,$3,$4,$5,$6)`, sequenceID(30+n), sequenceW, sequenceC, sequenceUser, row[0], row[1])
	}
	sequenceMigrateUp(t, owner)
	const batch = "SELECT message_sequence_private.backfill_batch($1,$2,NULL,1)"
	_, err := owner.Exec(t.Context(), batch, sequenceW, sequenceC)
	sequenceError(t, err, "55000")
	sequenceExec(t, owner, sequenceActivation(t))
	sequenceExec(t, owner, "BEGIN")
	sequenceScalar(t, owner, batch, 1, sequenceW, sequenceC)
	other := sequenceConnection(t, dsn, "nchat_migrator")
	_, err = other.Exec(t.Context(), batch, sequenceW, sequenceC)
	sequenceError(t, err, "55P03")
	sequenceExec(t, owner, "ROLLBACK")
	sequenceScalar(t, app, "SELECT count(*) FROM chat.messages WHERE message_seq IS NULL", int64(4))
	sequenceScalar(t, owner, batch, 1, sequenceW, sequenceC)
	sequenceExpectInsert(t, app, 34, sequenceW, sequenceC, 1)
	for range 3 {
		sequenceScalar(t, owner, batch, 1, sequenceW, sequenceC)
	}
	sequenceScalar(t, owner, batch, 0, sequenceW, sequenceC)
	sequenceScalar(t, app, "SELECT string_agg(right(id::text,2), ',' ORDER BY message_seq) FROM chat.messages",
		"31,33,32,30,34")
	_, err = app.Exec(t.Context(), "SELECT message_sequence_private.backfill_batch($1,$2,NULL,1)", sequenceW, sequenceC)
	sequenceError(t, err, "42501")
}

func TestMessageSequencePostgreSQL_BackfillDMAndConcurrentDelete(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	deleter := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	for n, created := range []string{"2025-02-01", "2025-01-01", "2025-03-01"} {
		sequenceInsertDM(t, app, 70+n, created)
	}
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, sequenceActivation(t))
	before := "SELECT md5(string_agg(row(s.*)::text, ',' ORDER BY s.user_id, s.channel_id, s.dm_conversation_id)) FROM chat.conversation_read_state s"
	var readState string
	if err := owner.QueryRow(t.Context(), "SELECT coalesce(("+before+"),'')").Scan(&readState); err != nil {
		t.Fatal(err)
	}

	// The batch waits for the author's uncommitted delete, then numbers the row.
	sequenceExec(t, deleter, "BEGIN")
	sequenceExec(t, deleter, "UPDATE chat.messages SET status='deleted' WHERE id=$1", sequenceID(72))
	result := make(chan error, 1)
	go func() {
		_, err := owner.Exec(t.Context(), "SELECT message_sequence_private.backfill_batch($1,NULL,$2,2)", sequenceW, sequenceDM)
		result <- err
	}()
	sequenceWaitForLock(t, monitor, owner, deleter)
	sequenceExec(t, deleter, "COMMIT")
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, owner, "SELECT message_sequence_private.backfill_batch($1,NULL,$2,2)", 1, sequenceW, sequenceDM)
	sequenceScalar(t, app, `SELECT string_agg(message_seq::text||status, ',' ORDER BY created_at) FROM chat.messages
		WHERE dm_conversation_id=$1`, "-3active,-2active,-1deleted", sequenceDM)
	sequenceScalar(t, owner, "SELECT coalesce(("+before+"),'')", readState)
}

func TestMessageSequencePostgreSQL_ParentLockOrder(t *testing.T) {
	dsn, _, event := sequenceActivated(t)
	sequenceParentLockOrder(t, dsn, event)
}

// Without the parent pre-lock (P1) the same interleaving deadlocks: the sender
// holds the counter and waits for the conversation the membership change holds.
func TestMessageSequencePostgreSQL_ParentLockOrderMutation(t *testing.T) {
	dsn, owner, event := sequenceActivated(t)
	sequenceExec(t, owner, `CREATE OR REPLACE FUNCTION message_sequence_private.assign() RETURNS trigger
		LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
		BEGIN
		    INSERT INTO message_sequence_private.counters AS counter (workspace_id, channel_id, dm_conversation_id, last_seq)
		    VALUES (NEW.workspace_id, NEW.channel_id, NEW.dm_conversation_id, 1)
		    ON CONFLICT (workspace_id, channel_id, dm_conversation_id) DO UPDATE SET last_seq = counter.last_seq + 1
		    RETURNING last_seq INTO NEW.message_seq;
		    RETURN NEW;
		END $$`)
	send := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	sequenceExec(t, event, "BEGIN")
	sequenceExec(t, event, "SELECT id FROM chat.channels WHERE id=$1 FOR UPDATE", sequenceD)
	result := make(chan error, 1)
	go func() {
		_, err := sequenceInsert(t.Context(), send, 45, sequenceW, sequenceD, "active", "2024-01-01T00:00:00Z")
		result <- err
	}()
	sequenceWaitForLock(t, monitor, send, event)
	_, eventErr := storage.InsertConversationEvent(t.Context(), event, storage.ConversationEventInput{
		WorkspaceID: sequenceW, ChannelID: sequenceD, ActorID: sequenceUser, Event: domain.ConversationEventMemberLeft,
	})
	_, _ = event.Exec(context.Background(), "ROLLBACK")
	sendErr := <-result
	if code := pgCode(eventErr) + pgCode(sendErr); code != "40P01" {
		t.Fatalf("without P1: event %v, send %v; want one 40P01", eventErr, sendErr)
	}
}

func pgCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

func sequenceParentLockOrder(t *testing.T, dsn string, event *pgx.Conn) {
	t.Helper()
	send := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	sequenceExec(t, event, "BEGIN")
	sequenceExec(t, event, "SELECT id FROM chat.channels WHERE id=$1 FOR UPDATE", sequenceD)
	result := make(chan error, 1)
	go func() {
		_, err := sequenceInsert(t.Context(), send, 40, sequenceW, sequenceD, "active", "2024-01-01T00:00:00Z")
		result <- err
	}()
	sequenceWaitForLock(t, monitor, send, event)
	left, err := storage.InsertConversationEvent(t.Context(), event, storage.ConversationEventInput{
		WorkspaceID: sequenceW, ChannelID: sequenceD, ActorID: sequenceUser, Event: domain.ConversationEventMemberLeft,
	})
	if err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, event, "SELECT message_seq FROM chat.messages WHERE id=$1", int64(1), left.ID)
	sequenceExec(t, event, "DELETE FROM chat.channel_members WHERE channel_id=$1 AND user_id=$2", sequenceD, sequenceUser)
	sequenceExec(t, event, "COMMIT")
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, send, "SELECT message_seq FROM chat.messages WHERE id=$1", int64(2), sequenceID(40))

	sequenceExec(t, send, "BEGIN")
	sequenceExpectInsert(t, send, 41, sequenceW2, sequenceC2, 1)
	go func() {
		_, err := event.Exec(t.Context(), "DELETE FROM chat.workspaces WHERE id=$1", sequenceW2)
		result <- err
	}()
	sequenceWaitForLock(t, monitor, event, send)
	sequenceExec(t, send, "COMMIT")
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, monitor, "SELECT count(*) FROM message_sequence_private.counters WHERE workspace_id=$1", int64(0), sequenceW2)
}

// The real send path with an auto-added mention, against a membership change that
// already holds the channel: the send waits before taking the counter, so both
// commit and the change's event is ordered first.
func TestMessageSequencePostgreSQL_AutoAddAgainstMembershipChange(t *testing.T) {
	dsn, owner, change := sequenceActivated(t)
	monitor := sequenceConnection(t, dsn, "")
	store := storage.NewPGXMessageStore(sequencePool(t, dsn))
	// Workspace members join public channels; a mention adds them only to a private one.
	sequenceExec(t, owner, "UPDATE chat.channels SET type='private' WHERE id=$1", sequenceD)
	sequenceExec(t, owner, "DELETE FROM chat.channel_members WHERE channel_id=$1 AND user_id=$2", sequenceD, sequenceUser2)
	sequenceExec(t, change, "BEGIN")
	sequenceExec(t, change, "SELECT id FROM chat.channels WHERE id=$1 FOR UPDATE", sequenceD)
	type outcome struct {
		message domain.Message
		err     error
	}
	result := make(chan outcome, 1)
	go func() {
		message, err := store.CreateMessage(t.Context(), storage.CreateMessageInput{
			WorkspaceID: sequenceW, ChannelID: sequenceD, SenderID: sequenceUser,
			BodyText: "@[Two](mention:user:" + sequenceUser2 + ")", BodyFormat: domain.MessageBodyFormatV3,
			MentionedUserIDs: []string{sequenceUser2},
		})
		result <- outcome{message, err}
	}()
	sequenceWaitUntil(t, monitor, "send blocked by the membership change",
		"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", change.PgConn().PID())
	added, err := storage.InsertConversationEvent(t.Context(), change, storage.ConversationEventInput{
		WorkspaceID: sequenceW, ChannelID: sequenceD, ActorID: sequenceUser, Event: domain.ConversationEventMemberLeft,
	})
	if err != nil {
		t.Fatal(err)
	}
	sequenceExec(t, change, "COMMIT")
	got := <-result
	if got.err != nil || len(got.message.AutoAddedMemberIDs) != 1 {
		t.Fatalf("auto-add send: %+v, %v", got.message.AutoAddedMemberIDs, got.err)
	}
	sequenceScalar(t, change, "SELECT message_seq FROM chat.messages WHERE id=$1", int64(1), added.ID)
	sequenceScalar(t, change, `SELECT array_agg(message_seq ORDER BY message_seq)::text FROM chat.messages
		WHERE channel_id=$1 AND id<>$2`, "{2,3}", sequenceD, added.ID)
}

// sequenceSerializableEvent runs the ownership protocol's first steps against a
// send in flight on the group DM: SERIALIZABLE, the conversation lock (which waits
// for the send), then the conversation event.
func sequenceSerializableEvent(t *testing.T, dsn string) error {
	t.Helper()
	sender := sequenceConnection(t, dsn, "nchat_app")
	ownership := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	sequenceExec(t, sender, "BEGIN")
	sequenceExec(t, sender, `INSERT INTO chat.messages(workspace_id,dm_conversation_id,sender_id) VALUES($1,$2,$3)`,
		sequenceW, sequenceDM, sequenceUser2)
	sequenceExec(t, ownership, "BEGIN ISOLATION LEVEL SERIALIZABLE")
	locked := make(chan error, 1)
	go func() {
		_, err := ownership.Exec(t.Context(), "SELECT chat.lock_ownership_conversation('dm',$1::uuid)", sequenceDM)
		locked <- err
	}()
	sequenceWaitForLock(t, monitor, ownership, sender)
	sequenceExec(t, sender, "COMMIT")
	if err := <-locked; err != nil {
		t.Fatal(err)
	}
	_, err := storage.InsertConversationEvent(t.Context(), ownership, storage.ConversationEventInput{
		WorkspaceID: sequenceW, DMConversationID: sequenceDM, ActorID: sequenceUser, Event: domain.ConversationEventMemberLeft,
	})
	_, _ = ownership.Exec(context.Background(), "ROLLBACK")
	return err
}

// The regression and its bound: with sequencing active, a SERIALIZABLE ownership
// mutation that waited for a send conflicts on the counter (40001), which it did
// not before activation; the real mutation still completes once, through retry.
func TestMessageSequencePostgreSQL_OwnershipSerializable(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	sequenceMigrateUp(t, owner)
	if err := sequenceSerializableEvent(t, dsn); err != nil {
		t.Fatalf("expanded schema: %v", err)
	}
	sequenceExec(t, owner, sequenceActivation(t))
	sequenceError(t, sequenceSerializableEvent(t, dsn), "40001")

	sequenceExec(t, owner, "SELECT chat.backfill_conversation_ownership()")
	sequenceExec(t, owner, ownershipActivationTransaction(t, readChatMigration(t, "../../scripts/db/ownership/activate.sql")))
	sender := sequenceConnection(t, dsn, "nchat_app")
	queued := sequenceConnection(t, dsn, "nchat_app")
	monitor := sequenceConnection(t, dsn, "")
	store := storage.NewPGXOwnershipStore(sequencePool(t, dsn))
	input := storage.OwnershipMutation{
		Scope:        storage.OwnershipScope{WorkspaceID: sequenceW, Kind: "dm", ConversationID: sequenceDM, ActorID: sequenceUser},
		TargetUserID: sequenceUser2, Role: domain.ConversationAdmin, Operation: "transfer-and-leave", IdempotencyKey: "seq-1216",
	}
	const send = `INSERT INTO chat.messages(workspace_id,dm_conversation_id,sender_id) VALUES($1,$2,$3)`
	sequenceExec(t, sender, "BEGIN")
	sequenceExec(t, sender, send, sequenceW, sequenceDM, sequenceUser2)
	type outcome struct {
		result storage.OwnershipMutationResult
		err    error
	}
	mutated := make(chan outcome, 1)
	go func() {
		result, err := store.Mutate(t.Context(), input)
		mutated <- outcome{result, err}
	}()
	sequenceWaitUntil(t, monitor, "mutation blocked by the send",
		"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", sender.PgConn().PID())
	// A second send queues behind the mutation and runs when its first attempt aborts.
	queuedDone := make(chan error, 1)
	go func() {
		_, err := queued.Exec(t.Context(), send, sequenceW, sequenceDM, sequenceUser2)
		queuedDone <- err
	}()
	sequenceWaitUntil(t, monitor, "second send queued",
		"SELECT cardinality(pg_blocking_pids($1::integer)) > 0", queued.PgConn().PID())
	sequenceExec(t, sender, "COMMIT")
	if err := <-queuedDone; err != nil {
		t.Fatal(err)
	}
	got := <-mutated
	if got.err != nil || got.result.EventID == "" || got.result.Replayed {
		t.Fatalf("mutation under concurrent sends: %+v, %v", got.result, got.err)
	}
	replay, err := store.Mutate(t.Context(), input)
	if err != nil || !replay.Replayed || replay.EventID != got.result.EventID {
		t.Fatalf("replay: %+v, %v", replay, err)
	}
	sequenceScalar(t, monitor, "SELECT count(*) FROM chat.ownership_requests WHERE idempotency_key='seq-1216'", int64(1))
	sequenceScalar(t, monitor, "SELECT count(*) FROM chat.messages WHERE dm_conversation_id=$1 AND event_type IS NOT NULL",
		int64(1), sequenceDM)
	sequenceScalar(t, monitor, `SELECT count(DISTINCT message_seq) = count(*) AND min(message_seq) = 1 FROM chat.messages
		WHERE dm_conversation_id=$1 AND message_seq IS NOT NULL`, true, sequenceDM)
}
