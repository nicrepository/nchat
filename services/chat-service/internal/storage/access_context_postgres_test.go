package storage_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The read receipt policy and the access context (issue #1226, migration 000087)
// on the #1364 fixture. Revocations are plain SQL on purpose: that is what an
// older release or an operator runs, with no code that knows about marks.

const receiptPolicyDown = "000087_read_receipt_policy.down.sql"

func (w exposureWorld) requireStale(t *testing.T, what, accessContext string, ids ...string) {
	t.Helper()
	before := w.fingerprint(t)
	if recorded, err := w.record(t, accessContext, ids...); recorded || !errors.Is(err, domain.ErrExposureContextStale) {
		t.Fatalf("%s: recorded = %v, err = %v, want ErrExposureContextStale", what, recorded, err)
	}
	if w.fingerprint(t) != before {
		t.Fatalf("%s: a refused write changed the table", what)
	}
}

func (w exposureWorld) conversationType() string {
	switch w.id {
	case exposureDirect:
		return readreceiptpolicy.ConversationDirect
	case sequenceDM:
		return readreceiptpolicy.ConversationGroup
	default:
		return readreceiptpolicy.ConversationChannel
	}
}

func setReceiptMode(t *testing.T, conn *pgx.Conn, mode readreceiptpolicy.Mode) {
	t.Helper()
	sequenceExec(t, conn, `UPDATE chat.workspaces SET read_receipts_mode = $2 WHERE id = $1`, sequenceW, string(mode))
}

// ── Policy ──────────────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ReceiptPolicyStartsDisabled(t *testing.T) {
	_, owner, app := sequenceActivated(t)
	disabled := `SELECT count(*) FROM chat.workspaces WHERE read_receipts_mode = 'disabled' AND NOT read_receipts_reader_names`
	sequenceScalar(t, app, disabled, int64(3)) // They existed before the migration.
	sequenceExec(t, owner, `BEGIN;
		INSERT INTO chat.workspaces(id,slug,name) VALUES('02000000-0000-0000-0000-000000000031','new','New');
		INSERT INTO chat.channels(workspace_id,slug,display_name,type,is_general) VALUES('02000000-0000-0000-0000-000000000031','general','General','public',true);
		COMMIT;`)
	sequenceScalar(t, app, disabled, int64(4))
	sequenceScalar(t, app, `SELECT count(*) FROM chat.workspaces w JOIN chat.access_marks m ON m.scope_id = w.id`, int64(4))

	// The CHECK and the shared vocabulary hold the same modes.
	for _, mode := range readreceiptpolicy.Modes {
		setReceiptMode(t, app, mode)
	}
	for _, mode := range []string{"", "DISABLED", "channels"} {
		_, err := app.Exec(t.Context(), `UPDATE chat.workspaces SET read_receipts_mode = $1`, mode)
		requirePostgresConstraint(t, err, "workspaces_read_receipts_mode_check")
	}
}

func TestMessageSequencePostgreSQL_ReceiptPolicyDecidesByConversationType(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		widest := w.context(t)
		recorded := []int64{}
		for i, mode := range readreceiptpolicy.Modes {
			setReceiptMode(t, w.app, mode)
			accessContext, allowed := w.context(t), mode.Allows(w.conversationType())
			if (accessContext != "") != allowed {
				t.Fatalf("%s: context %q, allowed %v", mode, accessContext, allowed)
			}
			w.requireStale(t, string(mode)+" after another policy", widest, sequenceID(i+1))
			w.requireStale(t, string(mode)+" without a context", "", sequenceID(i+1))
			if allowed {
				w.expose(t, string(mode), true, sequenceID(i+1))
				recorded = append(recorded, int64(i+1))
			}
			// Whatever the mode, history stays and nothing missed is filled in.
			w.requireExposed(t, string(mode), recorded)
		}
	})
}

// The type belongs to the statement as well: a context cannot be built for a mode
// that does not reach the conversation, not even by who knows the marks.
func TestMessageSequencePostgreSQL_ReceiptPolicyIsCheckedApartFromTheContext(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 1)
	accessContext := w.context(t)
	sequenceExec(t, w.owner, `ALTER TABLE chat.workspaces DISABLE TRIGGER access_mark_update`)
	setReceiptMode(t, w.owner, readreceiptpolicy.Direct)
	w.requireStale(t, "same marks, narrower policy", accessContext, sequenceID(1))
	setReceiptMode(t, w.owner, readreceiptpolicy.DirectAndGroups)
	if recorded, err := w.record(t, accessContext, sequenceID(1)); !recorded || err != nil {
		t.Fatalf("recorded = %v (%v)", recorded, err)
	}
}

// ── Revocations ─────────────────────────────────────────────────────────────

type accessCut struct {
	name, cut, restore string
	// onlyFor limits it to some targets, by name; none means every one.
	onlyFor []string
	// lost says the reader has no access between the two; otherwise they keep it
	// and only what was pending is refused.
	lost bool
}

// $1 conversation, $2 reader, $3 workspace.
const accessCutScope = `WITH scope AS MATERIALIZED (SELECT $1::uuid AS conversation, $2::uuid AS reader, $3::uuid AS workspace) `

var (
	membershipByRow = []string{"private channel"}
	dms             = []string{"group", "direct"}
)

var accessCuts = []accessCut{
	{"channel membership deleted and recreated", `DELETE FROM chat.channel_members m USING scope WHERE channel_id = conversation AND user_id = reader`,
		`INSERT INTO chat.channel_members(channel_id,user_id) SELECT conversation, reader FROM scope`, membershipByRow, true},
	{"left and reactivated", `UPDATE chat.dm_members SET status = 'left', left_at = now() FROM scope WHERE conversation_id = conversation AND user_id = reader`,
		`UPDATE chat.dm_members SET status = 'active', left_at = NULL FROM scope WHERE conversation_id = conversation AND user_id = reader`, dms, true},
	// Mention auto-add keeps joined_at, so it cannot tell the two periods apart.
	{"left and re-added by an upsert", `UPDATE chat.dm_members SET status = 'left', left_at = now() FROM scope WHERE conversation_id = conversation AND user_id = reader`,
		`INSERT INTO chat.dm_members(conversation_id,user_id) SELECT conversation, reader FROM scope
		 ON CONFLICT (conversation_id,user_id) DO UPDATE SET status = 'active', left_at = NULL`, dms, true},
	{"DM membership deleted and recreated", `DELETE FROM chat.dm_members m USING scope WHERE conversation_id = conversation AND user_id = reader`,
		`INSERT INTO chat.dm_members(conversation_id,user_id) SELECT conversation, reader FROM scope`, dms, true},
	{"suspended in the workspace", `UPDATE chat.workspace_members SET status = 'suspended' FROM scope WHERE workspace_id = workspace AND user_id = reader`,
		`UPDATE chat.workspace_members SET status = 'active' FROM scope WHERE workspace_id = workspace AND user_id = reader`, nil, true},
	{"role changed and back", `UPDATE chat.workspace_members SET role = 'guest' FROM scope WHERE workspace_id = workspace AND user_id = reader`,
		`UPDATE chat.workspace_members SET role = 'member' FROM scope WHERE workspace_id = workspace AND user_id = reader`, nil, false},
	{"channel archived", `UPDATE chat.channels SET status = 'archived' FROM scope WHERE id = conversation`,
		`UPDATE chat.channels SET status = 'active' FROM scope WHERE id = conversation`, []string{"public channel", "private channel"}, true},
	{"channel visibility changed and back", `UPDATE chat.channels SET type = CASE type WHEN 'public' THEN 'private' ELSE 'public' END FROM scope WHERE id = conversation`,
		`UPDATE chat.channels SET type = CASE type WHEN 'public' THEN 'private' ELSE 'public' END FROM scope WHERE id = conversation`, []string{"public channel", "private channel"}, false},
	{"DM archived", `UPDATE chat.dm_conversations SET status = 'archived' FROM scope WHERE id = conversation`,
		`UPDATE chat.dm_conversations SET status = 'active' FROM scope WHERE id = conversation`, dms, true},
	{"workspace disabled", `UPDATE chat.workspaces SET status = 'disabled' FROM scope WHERE id = workspace`,
		`UPDATE chat.workspaces SET status = 'active' FROM scope WHERE id = workspace`, nil, true},
	{"policy turned off and on", `UPDATE chat.workspaces SET read_receipts_mode = 'disabled' FROM scope WHERE id = workspace`,
		`UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' FROM scope WHERE id = workspace`, nil, false},
	{"reader names turned on and off", `UPDATE chat.workspaces SET read_receipts_reader_names = true FROM scope WHERE id = workspace`,
		`UPDATE chat.workspaces SET read_receipts_reader_names = false FROM scope WHERE id = workspace`, nil, false},
	// The session is left alone, as SQL that forgets it would.
	{"account suspended", `UPDATE auth.users SET status = 'suspended' FROM scope WHERE id = reader`,
		`UPDATE auth.users SET status = 'active' FROM scope WHERE id = reader`, nil, false},
	{"account deleted and restored", `UPDATE auth.users SET deleted_at = now() FROM scope WHERE id = reader`,
		`UPDATE auth.users SET deleted_at = NULL FROM scope WHERE id = reader`, nil, false},
}

func TestMessageSequencePostgreSQL_PendingExposuresDoNotSurviveARevocation(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		w.expose(t, "before any", true, sequenceID(1))
		for _, r := range accessCuts {
			if r.onlyFor != nil && !slices.Contains(r.onlyFor, w.name) {
				continue
			}
			t.Run(r.name, func(t *testing.T) {
				w := w
				scope := []any{w.id, sequenceUser2, sequenceW}
				pending := w.context(t)
				if pending == "" {
					t.Fatal("no context while access is whole")
				}
				sequenceExec(t, w.owner, accessCutScope+r.cut, scope...)
				_, err := w.record(t, pending, sequenceID(2))
				if want := map[bool]error{true: domain.ErrNotFound, false: domain.ErrExposureContextStale}[r.lost]; !errors.Is(err, want) {
					t.Fatalf("while revoked: %v, want %v", err, want)
				}
				sequenceExec(t, w.owner, accessCutScope+r.restore, scope...)
				w.requireStale(t, "after coming back", pending, sequenceID(2))
				// The reader can go on, and what they had recorded is still there.
				if recorded, err := w.record(t, w.context(t), sequenceID(1)); recorded || err != nil {
					t.Fatalf("with a new context: recorded = %v (%v)", recorded, err)
				}
				w.requireExposed(t, "history", []int64{1})
			})
		}
	})
}

// Every member trigger is there for DELETE, and the cascade of a conversation or
// workspace leaves its own mark and not one per member.
func TestMessageSequencePostgreSQL_MarksDoNotPileUp(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	count := func(want int64) {
		t.Helper()
		sequenceScalar(t, w.owner, `SELECT count(*) FROM chat.access_marks`, want)
	}
	count(3) // The workspaces.
	for range 5 {
		sequenceExec(t, w.owner, `UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`, w.id, sequenceUser2)
		sequenceExec(t, w.owner, `UPDATE chat.dm_members SET status = 'active', left_at = NULL WHERE conversation_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	}
	count(4)

	// What does not touch access rotates nothing, and neither do reads and writes.
	marks := `SELECT md5(string_agg(m::text, '' ORDER BY m::text)) FROM chat.access_marks m`
	var before string
	if err := w.owner.QueryRow(t.Context(), marks).Scan(&before); err != nil {
		t.Fatal(err)
	}
	w.send(t, 1, 3)
	w.expose(t, "an exposure", true, sequenceID(1))
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET name = 'Renamed', status = status, read_receipts_mode = read_receipts_mode`)
	sequenceExec(t, w.owner, `UPDATE chat.channels SET display_name = display_name || '.'`)
	sequenceExec(t, w.owner, `UPDATE chat.dm_conversations SET updated_at = now()`)
	sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = role, status = status`)
	sequenceExec(t, w.owner, `UPDATE auth.users SET display_name = 'Someone'`)
	sequenceScalar(t, w.owner, marks, before)

	sequenceExec(t, w.owner, `DELETE FROM chat.dm_conversations WHERE id = $1`, w.id)
	count(5) // The conversation's; its two members added none.
	sequenceExec(t, w.owner, `DELETE FROM chat.messages; DELETE FROM chat.workspaces WHERE id = '`+sequenceW2+`'`)
	sequenceScalar(t, w.owner, `SELECT count(*) FROM chat.access_marks WHERE user_id <> '00000000-0000-0000-0000-000000000000'`, int64(1))
}

// ── Identity ────────────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ContextBelongsToOneSessionReaderAndConversation(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	const otherSession, foreignSession = "02000000-0000-0000-0000-000000000024", "02000000-0000-0000-0000-000000000025"
	sequenceExec(t, w.owner, `INSERT INTO auth.user_sessions(id,user_id) VALUES($1,$2),($3,$4)`, otherSession, sequenceUser2, foreignSession, sequenceUser)
	contexts, err := w.store.ExposureContexts(t.Context(), sequenceW, sequenceUser2, exposureSession)
	if err != nil || len(contexts) != len(exposureTargets) {
		t.Fatalf("contexts = %v (%v), want one per conversation", contexts, err)
	}
	seen := map[string]bool{}
	for key, value := range contexts {
		if len(value) != 64 || seen[value] || strings.Contains(value, "-") {
			t.Fatalf("%q: %q is not a digest of its own", key, value)
		}
		seen[value] = true
	}
	own := w.context(t)
	for what, try := range map[string]struct{ user, session, kind, id string }{
		"another session of the reader": {sequenceUser2, otherSession, w.kind, w.id},
		"another reader":                {sequenceUser, foreignSession, w.kind, w.id},
		"another reader's session":      {sequenceUser2, foreignSession, w.kind, w.id},
		"another conversation":          {sequenceUser2, exposureSession, storage.ConversationReadTargetDM, exposureDirect},
		"a channel":                     {sequenceUser2, exposureSession, storage.ConversationReadTargetChannel, sequenceC},
	} {
		if recorded, err := w.store.RecordExposures(t.Context(), sequenceW, try.user, try.session, try.kind, try.id, own, span(1, 4)); recorded || !errors.Is(err, domain.ErrExposureContextStale) {
			t.Fatalf("%s: recorded = %v, err = %v", what, recorded, err)
		}
	}
	// A session that ended refuses its own context, however it ended.
	for _, end := range []string{"revoked_at = now()", "idle_expires_at = now()", "absolute_expires_at = now()"} {
		sequenceExec(t, w.owner, `UPDATE auth.user_sessions SET `+end+` WHERE id = $1`, exposureSession)
		w.requireStale(t, end, own, sequenceID(1))
		sequenceExec(t, w.owner, `UPDATE auth.user_sessions SET revoked_at = NULL, idle_expires_at = 'infinity', absolute_expires_at = NULL`)
	}
	w.expose(t, "untouched by any of it", true, sequenceID(1))
	sequenceExec(t, w.owner, `DELETE FROM auth.user_sessions WHERE id = $1`, exposureSession)
	w.requireStale(t, "the session is gone", own, sequenceID(2))

	// Another workspace has none to give, and a stranger gets no row.
	for what, who := range map[string][2]string{"another workspace": {sequenceW2, sequenceUser2}, "a stranger": {sequenceW, sequenceID(77)}} {
		if got, err := w.store.ExposureContexts(t.Context(), who[0], who[1], exposureSession); err != nil || len(got) != 0 {
			t.Fatalf("%s: %v (%v)", what, got, err)
		}
	}
}

// ── Concurrency (decision T-2) ──────────────────────────────────────────────

// A write whose snapshot predates the commit of a revocation finishes; the next
// one, with the same context, does not.
func TestMessageSequencePostgreSQL_AWriteInFlightOutlivesTheRevocation(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	w.expose(t, "a row to wait for", true, sequenceID(1))
	accessContext := w.context(t)
	monitor, holder := sequenceConnection(t, w.dsn, ""), sequenceConnection(t, w.dsn, "nchat_app")
	sequenceExec(t, holder, "BEGIN")
	sequenceExec(t, holder, "SELECT 1 FROM chat.message_exposure FOR UPDATE")
	done := make(chan error, 1)
	go func() {
		_, err := w.record(t, accessContext, sequenceID(2))
		done <- err
	}()
	sequenceWaitUntil(t, monitor, "the exposure waiting for its row",
		"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", holder.PgConn().PID())
	setReceiptMode(t, w.app, readreceiptpolicy.Disabled)
	setReceiptMode(t, w.app, readreceiptpolicy.DirectGroupsAndChannels)
	sequenceExec(t, holder, "COMMIT")
	if err := <-done; err != nil {
		t.Fatalf("authorized before the revocation: %v", err)
	}
	w.requireStale(t, "started after it", accessContext, sequenceID(3))
	w.requireExposed(t, "one of the two", []int64{1, 2})
}

// A revocation that has not committed cuts nothing, and one rolled back never did.
func TestMessageSequencePostgreSQL_OnlyACommittedRevocationCounts(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	accessContext := w.context(t)
	revoker := sequenceConnection(t, w.dsn, "nchat_app")
	sequenceExec(t, revoker, "BEGIN")
	sequenceExec(t, revoker, `UPDATE chat.workspace_members SET role = 'guest' WHERE user_id = $1`, sequenceUser2)
	if _, err := w.record(t, accessContext, sequenceID(1)); err != nil {
		t.Fatalf("before the commit: %v", err)
	}
	sequenceExec(t, revoker, "ROLLBACK")
	if _, err := w.record(t, accessContext, sequenceID(2)); err != nil {
		t.Fatalf("after a rollback: %v", err)
	}
}

// Membership, role, archiving, policy, account and exposures of the same people
// at once, in no order in particular. PostgreSQL aborts a deadlock with 40P01.
func TestMessageSequencePostgreSQL_RevocationsAndExposuresDoNotDeadlock(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 300)
	const rounds = 40
	loops := map[string]string{
		"leave":   `UPDATE chat.dm_members SET status = CASE status WHEN 'active' THEN 'left' ELSE 'active' END, left_at = CASE status WHEN 'active' THEN now() END WHERE conversation_id = '` + w.id + `' AND user_id = '` + sequenceUser2 + `'`,
		"channel": `WITH gone AS (DELETE FROM chat.channel_members WHERE channel_id = '` + exposurePrivate + `' AND user_id = '` + sequenceUser2 + `' RETURNING 1) SELECT 1 FROM gone`,
		"rejoin":  `INSERT INTO chat.channel_members(channel_id,user_id) VALUES('` + exposurePrivate + `','` + sequenceUser2 + `') ON CONFLICT DO NOTHING`,
		"role":    `UPDATE chat.workspace_members SET role = CASE role WHEN 'guest' THEN 'member' ELSE 'guest' END WHERE user_id = '` + sequenceUser2 + `'`,
		"archive": `UPDATE chat.dm_conversations SET status = CASE status WHEN 'active' THEN 'archived' ELSE 'active' END WHERE id = '` + w.id + `'`,
		"policy":  `UPDATE chat.workspaces SET read_receipts_reader_names = NOT read_receipts_reader_names WHERE id = '` + sequenceW + `'`,
		"account": `UPDATE auth.users SET status = CASE status WHEN 'active' THEN 'suspended' ELSE 'active' END WHERE id = '` + sequenceUser2 + `'`,
	}
	var wg sync.WaitGroup
	failures := make(chan error, 2*len(loops)+4)
	for name, sql := range loops {
		for range 2 {
			conn := sequenceConnection(t, w.dsn, "nchat_app")
			wg.Go(func() {
				for range rounds {
					if _, err := conn.Exec(t.Context(), sql); err != nil {
						failures <- fmt.Errorf("%s: %w", name, err)
						return
					}
				}
			})
		}
	}
	for tab := range 4 {
		wg.Go(func() {
			for n := range rounds {
				contexts, err := w.store.ExposureContexts(t.Context(), sequenceW, sequenceUser2, exposureSession)
				if err == nil {
					_, err = w.record(t, contexts[w.kind+"\x00"+w.id], sequenceID((tab*rounds+n)%300+1))
				}
				if err != nil && !errors.Is(err, domain.ErrNotFound) && !errors.Is(err, domain.ErrExposureContextStale) {
					failures <- err
					return
				}
			}
		})
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
}

// ── Migration 000087, permissions and recovery ──────────────────────────────

func TestMessageSequencePostgreSQL_ReceiptPolicyMigration(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	w.expose(t, "a receipt", true, sequenceID(1))
	receipts, accessContext := w.fingerprint(t), w.context(t)
	down, up := readChatMigration(t, receiptPolicyDown), readChatMigration(t, strings.Replace(receiptPolicyDown, ".down.", ".up.", 1))
	_, rest, _ := strings.Cut(down, "-- @guard\n")
	guard, _, found := strings.Cut(rest, "-- @end-guard\n")
	if !found {
		t.Fatal("the down of 000087 lost its guard markers: a refusal would leave it dirty")
	}
	for name, sql := range map[string]string{"guard": guard, "down": down} {
		_, err := w.owner.Exec(t.Context(), sql)
		if message, _ := sequenceRejection(t, err, "55000"); !strings.Contains(message, "000087 does not go down") {
			t.Fatalf("%s: %s", name, message)
		}
		sequenceExec(t, w.owner, "ROLLBACK")
	}
	w.expose(t, "a refused down changes nothing", false, sequenceID(1))

	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'disabled'`)
	sequenceExec(t, w.owner, `SELECT chat.close_exposure_collection('test')`)
	sequenceExec(t, w.owner, readChatMigration(t, exposureGateDown))
	sequenceExec(t, w.owner, guard)
	sequenceExec(t, w.owner, down)
	sequenceScalar(t, w.owner, `SELECT NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname LIKE 'access\_mark\_%')
		AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'rotate_access_mark')
		AND to_regclass('chat.access_marks') IS NULL
		AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'chat.workspaces'::regclass AND attname LIKE 'read\_receipts\_%' AND NOT attisdropped)`, true)
	sequenceExec(t, w.owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceExec(t, w.app, `UPDATE chat.workspace_members SET role = 'guest' WHERE user_id = $1`, sequenceUser2)
	sequenceExec(t, w.app, `UPDATE chat.workspace_members SET role = 'member' WHERE user_id = $1`, sequenceUser2)
	if w.fingerprint(t) != receipts {
		t.Fatal("the down touched the receipts")
	}

	sequenceExec(t, w.owner, up)
	sequenceExec(t, w.owner, readChatMigration(t, strings.Replace(exposureGateDown, ".down.", ".up.", 1)))
	sequenceExec(t, w.owner, sequenceScript(t, "grant-runtime.sql"))
	openCollection(t, w.owner)
	setReceiptMode(t, w.owner, readreceiptpolicy.DirectGroupsAndChannels)
	w.requireStale(t, "from before the down", accessContext, sequenceID(2))
	w.expose(t, "a new context", true, sequenceID(2))
}

func TestMessageSequencePostgreSQL_RuntimeReadsMarksAndWritesNone(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	refused := func(when string) {
		t.Helper()
		for _, sql := range []string{
			"INSERT INTO chat.access_marks(scope_id) VALUES(gen_random_uuid())", "UPDATE chat.access_marks SET mark = scope_id",
			"DELETE FROM chat.access_marks", "TRUNCATE chat.access_marks", "SELECT chat.rotate_access_mark()",
			"ALTER TABLE chat.workspaces DISABLE TRIGGER access_mark_update",
		} {
			_, err := w.app.Exec(t.Context(), sql)
			if code := pgCode(err); code != "42501" {
				t.Fatalf("%s: %s: SQLSTATE %q (%v)", when, sql, code, err)
			}
		}
		sequenceScalar(t, w.app, "SELECT count(*) > 0 FROM chat.access_marks", true)
	}
	refused("after the grant hook")
	// The migration alone is enough: its own revoke covers the default privileges.
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'disabled'`)
	w.withoutGate(t, func() {
		sequenceExec(t, w.owner, readChatMigration(t, receiptPolicyDown))
		sequenceExec(t, w.owner, readChatMigration(t, strings.Replace(receiptPolicyDown, ".down.", ".up.", 1)))
	})
	refused("after the migration alone")
	sequenceScalar(t, w.owner, `SELECT pg_get_userbyid(proowner)::text || ' ' || prosecdef::text || ' ' || proconfig::text FROM pg_proc WHERE proname = 'rotate_access_mark'`,
		`nchat_migrator true {"search_path=pg_catalog, pg_temp"}`)

	// A revocation never fails for want of a grant on the marks.
	sequenceExec(t, w.owner, "REVOKE ALL ON chat.access_marks FROM nchat_app")
	sequenceExec(t, w.app, `UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	sequenceScalar(t, w.owner, `SELECT count(*) FROM chat.access_marks WHERE scope_id = $1 AND user_id = $2`, int64(1), w.id, sequenceUser2)
}

// A restore brings back the marks of its snapshot, so a context issued then
// would work again; the operator's script is what ends it.
func TestMessageSequencePostgreSQL_RestoreNeedsTheInvalidationScript(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		pending := w.context(t)
		sequenceExec(t, w.owner, `CREATE TEMP TABLE snapshot AS SELECT * FROM chat.access_marks`)
		sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = 'guest' WHERE user_id = $1`, sequenceUser2)
		sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = 'member' WHERE user_id = $1`, sequenceUser2)
		w.requireStale(t, "revoked", pending, sequenceID(1))
		sequenceExec(t, w.owner, `TRUNCATE chat.access_marks`)
		if got := w.context(t); got != "" {
			t.Fatalf("a workspace without a mark gave the context %q", got)
		}
		sequenceExec(t, w.owner, `INSERT INTO chat.access_marks SELECT * FROM snapshot`)
		if w.context(t) != pending {
			t.Fatal("the fixture is not a restore: the old context did not come back")
		}
		script := sequenceScript(t, "invalidate-exposure-contexts.sql")
		sequenceExec(t, w.owner, script)
		// It closes the collection too (000089); opened again, the old context is still over.
		if _, err := w.record(t, pending, sequenceID(1)); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("after the script: %v", err)
		}
		openCollection(t, w.owner)
		w.requireStale(t, "after the script", pending, sequenceID(1))
		w.expose(t, "a new context", true, sequenceID(1))
		_, err := w.app.Exec(t.Context(), script)
		sequenceError(t, err, "42501")
		sequenceExec(t, w.app, "ROLLBACK")
	})
}

// ── What a change of policy invalidates ─────────────────────────────────────

func TestMessageSequencePostgreSQL_PolicyChangesFindTheExposedConversations(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 2)
	if got, err := w.store.ExposedConversations(t.Context(), sequenceW); err != nil || len(got) != 0 {
		t.Fatalf("nothing exposed: %v (%v)", got, err)
	}
	w.expose(t, "the group", true, sequenceID(1))
	want := []domain.ExposedConversation{{WorkspaceID: sequenceW, TargetType: "dm", TargetID: w.id, Type: "group"}}
	if got, err := w.store.ExposedConversations(t.Context(), sequenceW); err != nil || !slices.Equal(got, want) {
		t.Fatalf("exposed = %v (%v)", got, err)
	}
	if got, err := w.store.ExposedConversations(t.Context(), sequenceW2); err != nil || len(got) != 0 {
		t.Fatalf("another workspace: %v (%v)", got, err)
	}
	policies, err := w.store.ReceiptPolicies(t.Context())
	if err != nil || policies[sequenceW] != (readreceiptpolicy.Policy{Mode: readreceiptpolicy.DirectGroupsAndChannels}) || policies[sequenceW2].Mode != readreceiptpolicy.Disabled {
		t.Fatalf("policies = %v (%v)", policies, err)
	}
}
