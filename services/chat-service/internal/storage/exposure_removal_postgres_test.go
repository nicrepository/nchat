package storage_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Removing what a permanently deleted account was shown (issue #1226, P4,
// migration 000088) on the #1364 fixture.

const (
	exposureRemovalDown = "000088_message_exposure_removal.down.sql"
	// What the future deletion flow commits before it asks for the removal.
	deleteForGood = `WITH closed AS (UPDATE auth.user_sessions SET revoked_at = now() WHERE user_id = $1)
		UPDATE auth.users SET status = 'deleted', deleted_at = now(), anonymized_at = now() WHERE id = $1`
	// Rows straight into the table, one per block, for tests about many of them.
	exposeBlocks = `INSERT INTO chat.message_exposure(workspace_id,channel_id,dm_conversation_id,block,user_id,bits)
		SELECT $1, $2, $3, b, $4, set_bit(repeat('0',256)::bit(256), 1, 1) FROM generate_series(1, $5::int) b`
	exposuresOf = `SELECT count(*) FROM chat.message_exposure WHERE user_id = $1`
)

type signalLog []domain.ExposedConversation

func (l *signalLog) InvalidateReadCounts(workspaceID, targetType, targetID string) {
	*l = append(*l, domain.ExposedConversation{WorkspaceID: workspaceID, TargetType: targetType, TargetID: targetID})
}

func TestMessageSequencePostgreSQL_RemovalTakesOneReaderEverywhere(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[0])
	sequenceExec(t, w.owner, `INSERT INTO auth.users(id) VALUES($1)`, sequenceID(70))
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE id = $1`, sequenceW2)
	for _, reader := range []string{sequenceUser2, sequenceID(70)} {
		sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, reader, 1203)
		sequenceExec(t, w.app, exposeBlocks, sequenceW, nil, sequenceDM, reader, 2)
		sequenceExec(t, w.app, exposeBlocks, sequenceW2, sequenceC2, nil, reader, 1)
	}
	sequenceExec(t, w.app, `INSERT INTO chat.message_exposure(workspace_id,dm_conversation_id,block,user_id,bits,exposed_min)
		VALUES($1,$2,0,$3,set_bit(repeat('0',256)::bit(256),0,1),7 || array_fill(NULL::int,ARRAY[255]))`, sequenceW, exposureDirect, sequenceUser2)
	kept := `SELECT md5(string_agg(e::text || xmin::text, '' ORDER BY e::text)) FROM chat.message_exposure e WHERE user_id = '` + sequenceID(70) + `'`
	var before string
	if err := w.app.QueryRow(t.Context(), kept).Scan(&before); err != nil {
		t.Fatal(err)
	}
	var signals signalLog
	remover := service.NewExposureRemover(w.store, &signals)

	// Nothing short of a permanent deletion is accepted, and nothing is touched.
	for what, state := range map[string]string{
		"active":                 `status = 'active', deleted_at = NULL, anonymized_at = NULL`,
		"suspended":              `status = 'suspended', deleted_at = NULL, anonymized_at = NULL`,
		"soft-deleted":           `status = 'deleted', deleted_at = now(), anonymized_at = NULL`,
		"anonymized but active":  `status = 'active', deleted_at = NULL, anonymized_at = now()`,
		"deleted without a date": `status = 'deleted', deleted_at = NULL, anonymized_at = now()`,
	} {
		sequenceExec(t, w.owner, `UPDATE auth.users SET `+state+` WHERE id = $1`, sequenceUser2)
		if err := remover.Remove(t.Context(), sequenceUser2); !errors.Is(err, domain.ErrAccountNotDeleted) {
			t.Fatalf("%s: %v", what, err)
		}
	}
	sequenceScalar(t, w.app, exposuresOf, int64(1207), sequenceUser2)
	if len(signals) != 0 {
		t.Fatalf("a refusal signalled %v", signals)
	}

	sequenceExec(t, w.app, deleteForGood, sequenceUser2)
	// One batch, as if the process had stopped after it: bounded, and resumable.
	if first, err := w.store.RemoveDeletedAccountExposures(t.Context(), sequenceUser2); err != nil || len(first) == 0 {
		t.Fatalf("first batch: %v (%v)", first, err)
	}
	sequenceScalar(t, w.app, exposuresOf, int64(707), sequenceUser2)
	if err := remover.Remove(t.Context(), sequenceUser2); err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, w.app, exposuresOf, int64(0), sequenceUser2)
	sequenceScalar(t, w.app, kept, before)
	for _, want := range []domain.ExposedConversation{
		{WorkspaceID: sequenceW, TargetType: "channel", TargetID: sequenceC}, {WorkspaceID: sequenceW, TargetType: "dm", TargetID: sequenceDM},
		{WorkspaceID: sequenceW, TargetType: "dm", TargetID: exposureDirect}, {WorkspaceID: sequenceW2, TargetType: "channel", TargetID: sequenceC2},
	} {
		if !slices.Contains(signals, want) {
			t.Errorf("%v was not signalled: %v", want, signals)
		}
	}
	// Again: nothing to do and nothing to say.
	signals = nil
	if err := remover.Remove(t.Context(), sequenceUser2); err != nil || len(signals) != 0 {
		t.Fatalf("repeated: %v, %v", signals, err)
	}
	// A hard delete leaves no row to ask about, and is just as final.
	sequenceExec(t, w.owner, `DELETE FROM chat.dm_members WHERE user_id = $1`, sequenceID(70))
	sequenceExec(t, w.owner, `DELETE FROM auth.users WHERE id = $1`, sequenceID(70))
	if err := remover.Remove(t.Context(), sequenceID(70)); err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(0))
}

// The last write that was authorized before the deletion holds the reader's lock:
// the removal waits for it and takes what it stored. Nobody else waits.
func TestMessageSequencePostgreSQL_RemovalWaitsForAWriteInFlight(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	accessContext := w.context(t)
	monitor, holder := sequenceConnection(t, w.dsn, ""), sequenceConnection(t, w.dsn, "nchat_app")
	// The writer passes the barrier and stops at the row of another transaction.
	w.expose(t, "a row to wait for", true, sequenceID(1))
	sequenceExec(t, holder, "BEGIN")
	sequenceExec(t, holder, "SELECT 1 FROM chat.message_exposure FOR UPDATE")
	written := make(chan error, 1)
	go func() { _, err := w.record(t, accessContext, sequenceID(2)); written <- err }()
	sequenceWaitUntil(t, monitor, "the write waiting for its row",
		"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", holder.PgConn().PID())

	sequenceExec(t, w.app, deleteForGood, sequenceUser2)
	removed := make(chan error, 1)
	go func() {
		removed <- service.NewExposureRemover(w.store, &signalLog{}).Remove(t.Context(), sequenceUser2)
	}()
	sequenceWaitUntil(t, monitor, "the removal waiting for the write",
		"SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND NOT granted)")
	// Another reader writes meanwhile.
	sequenceExec(t, w.app, exposeBlocks, sequenceW, nil, w.id, sequenceUser, 1)

	sequenceExec(t, holder, "COMMIT")
	if err := <-written; err != nil {
		t.Fatalf("authorized before the deletion: %v", err)
	}
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, w.app, exposuresOf, int64(0), sequenceUser2)
	sequenceScalar(t, w.app, exposuresOf, int64(1), sequenceUser)
}

// The other order, the one repeating a DELETE cannot survive: the write took its
// snapshot before the deletion and reaches the table after the removal is over.
func TestMessageSequencePostgreSQL_ALateWriteCannotBringExposuresBack(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		w.expose(t, "before", true, sequenceID(1))
		accessContext := w.context(t)
		monitor, gate := sequenceConnection(t, w.dsn, ""), sequenceConnection(t, w.dsn, "")
		// A trigger that sorts before the barrier stops the write in between.
		sequenceExec(t, w.owner, `CREATE FUNCTION chat.test_gate() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN PERFORM pg_advisory_xact_lock_shared(1226); RETURN NEW; END $$;
			CREATE TRIGGER a_test_gate BEFORE INSERT ON chat.message_exposure FOR EACH ROW EXECUTE FUNCTION chat.test_gate()`)
		sequenceExec(t, gate, "SELECT pg_advisory_lock(1226)")
		type answer struct {
			recorded bool
			err      error
		}
		written := make(chan answer, 1)
		go func() {
			recorded, err := w.record(t, accessContext, sequenceID(2))
			written <- answer{recorded, err}
		}()
		sequenceWaitUntil(t, monitor, "the write at the gate",
			"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", gate.PgConn().PID())

		sequenceExec(t, w.app, deleteForGood, sequenceUser2)
		if err := service.NewExposureRemover(w.store, &signalLog{}).Remove(t.Context(), sequenceUser2); err != nil {
			t.Fatal(err)
		}
		sequenceExec(t, gate, "SELECT pg_advisory_unlock(1226)")
		if got := <-written; got.err != nil || got.recorded {
			t.Fatalf("the late write: recorded = %v (%v)", got.recorded, got.err)
		}
		sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(0))
	})
}

// Neither side can be run on a snapshot older than its lock, and SQL that knows
// nothing of the barrier obeys it.
func TestMessageSequencePostgreSQL_TheBarrierHoldsForEveryWriter(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[0])
	old := func(sql string, args ...any) {
		t.Helper()
		tx, err := w.app.BeginTx(t.Context(), pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
		if err != nil {
			t.Fatal(err)
		}
		_, err = tx.Exec(t.Context(), sql, args...)
		sequenceError(t, err, "55000")
		_ = tx.Rollback(t.Context())
	}
	old(exposeBlocks, sequenceW, sequenceC, nil, sequenceUser2, 1)
	sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, sequenceUser2, 1)
	sequenceExec(t, w.app, deleteForGood, sequenceUser2)
	old(`SELECT * FROM chat.remove_deleted_account_exposures($1, 10)`, sequenceUser2)
	sequenceScalar(t, w.app, exposuresOf, int64(1), sequenceUser2)
	sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, sequenceUser2, 3)
	sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, sequenceID(71), 1) // Nobody.
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(1))
}

// Rows held by the deletion of their conversation are left to it: the removal
// says it is not over, instead of deadlocking or claiming that it is.
func TestMessageSequencePostgreSQL_RemovalDoesNotFightAConversationsDeletion(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	sequenceExec(t, w.app, exposeBlocks, sequenceW, nil, w.id, sequenceUser2, 3)
	sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, sequenceUser2, 3)
	sequenceExec(t, w.app, deleteForGood, sequenceUser2)
	for _, end := range []string{"ROLLBACK", "COMMIT"} {
		deleter := sequenceConnection(t, w.dsn, "nchat_migrator")
		sequenceExec(t, deleter, "BEGIN")
		sequenceExec(t, deleter, `DELETE FROM chat.dm_conversations WHERE id = $1`, w.id)
		var signals signalLog
		remover := service.NewExposureRemover(w.store, &signals)
		if err := remover.Remove(t.Context(), sequenceUser2); !errors.Is(err, domain.ErrExposureRemovalIncomplete) {
			t.Fatalf("while the conversation is being deleted: %v", err)
		}
		sequenceScalar(t, w.app, exposuresOf, int64(3), sequenceUser2)
		sequenceExec(t, deleter, end)
	}
	if err := service.NewExposureRemover(w.store, &signalLog{}).Remove(t.Context(), sequenceUser2); err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, w.app, exposuresOf, int64(0), sequenceUser2)
}

// A batch that does not commit removes nothing and signals nothing.
func TestMessageSequencePostgreSQL_AnInterruptedRemovalResumes(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[0])
	sequenceExec(t, w.app, exposeBlocks, sequenceW, sequenceC, nil, sequenceUser2, 3)
	sequenceExec(t, w.app, deleteForGood, sequenceUser2)
	// Fails at COMMIT, after every row was deleted and returned.
	sequenceExec(t, w.owner, `CREATE FUNCTION chat.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'lost'; END $$;
		CREATE CONSTRAINT TRIGGER test_fail AFTER DELETE ON chat.message_exposure DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.test_fail()`)
	var signals signalLog
	remover := service.NewExposureRemover(w.store, &signals)
	if err := remover.Remove(t.Context(), sequenceUser2); err == nil || errors.Is(err, domain.ErrAccountNotDeleted) || len(signals) != 0 {
		t.Fatalf("a commit that failed: %v, signalled %v", err, signals)
	}
	sequenceScalar(t, w.app, exposuresOf, int64(3), sequenceUser2)
	sequenceExec(t, w.owner, `DROP TRIGGER test_fail ON chat.message_exposure`)
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := remover.Remove(cancelled, sequenceUser2); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled: %v", err)
	}
	if err := remover.Remove(t.Context(), sequenceUser2); err != nil || len(signals) != 1 {
		t.Fatalf("resumed: %v, signalled %v", err, signals)
	}
}

// ── Retention (decisions A-7, A-8 and T-8) ──────────────────────────────────

// What is not a deletion for good of the reader or of the conversation removes no
// bit: leaving, suspension, a policy turned off, archiving, a deleted message.
func TestMessageSequencePostgreSQL_ExposuresOutliveEverythingButDeletion(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		w.expose(t, "receipts", true, sequenceID(1), sequenceID(2))
		before := w.fingerprint(t)
		for _, sql := range []string{
			`UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE id = '` + sequenceID(1) + `'`,
			`UPDATE chat.workspaces SET read_receipts_mode = 'disabled'`,
			`DELETE FROM chat.channel_members WHERE user_id = '` + sequenceUser2 + `'`,
			`UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE user_id = '` + sequenceUser2 + `'`,
			`UPDATE auth.users SET status = 'suspended' WHERE id = '` + sequenceUser2 + `'`,
			`UPDATE chat.workspace_members SET status = 'suspended' WHERE user_id = '` + sequenceUser2 + `'`,
			`DELETE FROM chat.workspace_members WHERE user_id = '` + sequenceUser2 + `'`,
			`UPDATE chat.` + map[string]string{"channel": "channels", "dm": "dm_conversations"}[w.kind] + ` SET status = 'archived' WHERE id = '` + w.id + `'`,
		} {
			if w.id == sequenceC && strings.HasSuffix(sql, `SET status = 'archived' WHERE id = '`+sequenceC+`'`) {
				continue // The general channel is never archived.
			}
			sequenceExec(t, w.owner, sql)
			if w.fingerprint(t) != before {
				t.Fatalf("%s touched the receipts", sql)
			}
		}
	})
}

// Deleting a conversation, or its workspace, takes its receipts and no others.
func TestMessageSequencePostgreSQL_ExposuresGoWithTheirConversation(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE id = $1`, sequenceW2)
		sequenceExec(t, w.app, exposeBlocks, sequenceW2, sequenceC2, nil, sequenceUser2, 1)
		for _, target := range exposureTargets {
			channel, dm := any(nil), any(target.id)
			if target.kind == storage.ConversationReadTargetChannel {
				channel, dm = dm, channel
			}
			sequenceExec(t, w.app, exposeBlocks, sequenceW, channel, dm, sequenceUser2, 2)
		}
		if w.id != sequenceC { // A general channel is only deleted with its workspace.
			sequenceExec(t, w.owner, `DELETE FROM chat.`+map[string]string{"channel": "channels", "dm": "dm_conversations"}[w.kind]+` WHERE id = $1`, w.id)
			sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure WHERE COALESCE(channel_id, dm_conversation_id) = $1`, int64(0), w.id)
			sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(9))
		}
		sequenceExec(t, w.owner, `DELETE FROM chat.workspaces WHERE id = $1`, sequenceW)
		sequenceScalar(t, w.app, `SELECT string_agg(workspace_id::text, ',') FROM chat.message_exposure`, sequenceW2)
	})
}

// ── Migration 000088 ────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ExposureRemovalMigration(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	w.expose(t, "a receipt", true, sequenceID(1))
	before := w.fingerprint(t)
	installed := `SELECT count(*) FROM (
		SELECT 1 FROM pg_proc WHERE proname IN ('account_permanently_deleted','message_exposure_reader_barrier','remove_deleted_account_exposures')
		UNION ALL SELECT 1 FROM pg_trigger WHERE tgname = 'message_exposure_reader_barrier'
		UNION ALL SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('chat.message_exposure_user_idx') AND indisvalid) x`
	sequenceScalar(t, w.owner, installed, int64(5))
	sequenceExec(t, w.owner, readChatMigration(t, exposureRemovalDown))
	sequenceScalar(t, w.owner, installed, int64(0))
	w.expose(t, "an older schema", false, sequenceID(1))
	// The index may have been built beforehand, CONCURRENTLY.
	sequenceExec(t, w.owner, `CREATE INDEX CONCURRENTLY message_exposure_user_idx ON chat.message_exposure (user_id)`)
	sequenceExec(t, w.owner, readChatMigration(t, strings.Replace(exposureRemovalDown, ".down.", ".up.", 1)))
	sequenceExec(t, w.owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceScalar(t, w.owner, installed, int64(5))
	if w.fingerprint(t) != before {
		t.Fatal("the migration touched the receipts")
	}
	w.expose(t, "after both", true, sequenceID(2))
}
