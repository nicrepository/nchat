package storage_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The unread frontier in message_seq order (issue #1221, ADR-0006 D-8,
// migration 000084). It is written whatever the capability says, and only a
// store built WithSequenceUnread(true) derives unread from it.

// frontierOf is the stored frontier, nil when the row has none.
func (w unreadWorld) frontierOf(t *testing.T) *int64 {
	t.Helper()
	var frontier *int64
	if err := w.app.QueryRow(t.Context(), `SELECT unread_seq FROM chat.conversation_read_state
		WHERE user_id = $1 AND `+w.column+` = $2`, sequenceUser2, w.id).Scan(&frontier); err != nil {
		t.Fatalf("read the frontier: %v", err)
	}
	return frontier
}

func (w unreadWorld) requireFrontier(t *testing.T, what string, want int64) {
	t.Helper()
	if got := w.frontierOf(t); got == nil || *got != want {
		t.Fatalf("%s: unread_seq = %s, want %d", what, fmtPtr(got), want)
	}
}

// bySequence is the same world seen with the capability on.
func (w unreadWorld) bySequence(t *testing.T) unreadWorld {
	t.Helper()
	w.store = readSeqStore(t, w.dsn).WithSequenceUnread(true)
	return w
}

// readInOrder marks n read from a client whose timeline is in message_seq order.
func (w unreadWorld) readInOrder(t *testing.T, n int, epoch *int64) domain.ConversationReadState {
	t.Helper()
	var id *string
	if n != 0 {
		id = ptr(sequenceID(n))
	}
	state, err := w.store.MarkRead(t.Context(), sequenceW, sequenceUser2, w.kind, w.id, id, epoch, true)
	if err != nil {
		t.Fatalf("read through %d in order: %v", n, err)
	}
	return state
}

// requireSeqState requires the answer and the sidebar to agree on the count, the
// frontier and the first unread message; 0 is "none" for the last two.
func (w unreadWorld) requireSeqState(t *testing.T, what string, unread int, frontier, first int64) {
	t.Helper()
	listed, err := w.store.ReadStates(t.Context(), sequenceW, sequenceUser2)
	if err != nil {
		t.Fatalf("%s: list: %v", what, err)
	}
	state := listed[w.kind+"\x00"+w.id]
	gotFrontier, gotFirst := int64(0), int64(0)
	if state.ReadThrough != nil && state.ReadThrough.Seq != nil {
		gotFrontier = *state.ReadThrough.Seq
	}
	if state.FirstUnreadSeq != nil {
		gotFirst = *state.FirstUnreadSeq
	}
	if state.UnreadCount != unread || gotFrontier != frontier || gotFirst != first {
		t.Fatalf("%s: %d unread, through %d, first %d; want %d, %d, %d",
			what, state.UnreadCount, gotFrontier, gotFirst, unread, frontier, first)
	}
}

// ADR-0006 §6.5.1: A (message 2) is created before B (message 1) and published
// after it. Reading through B reads {B} by sequence and {A, B} by created_at.
func TestMessageSequencePostgreSQL_UnreadPredicateOnTheADRCounterexample(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-02")
		w.send(t, w.app, 2, "2025-01-01")
		// Capability off: the late commit is hidden, exactly as before (#1217).
		w.requireState(t, "legacy", w.read(t, 1, nil), 0, 0, 1)
		// The frontier written meanwhile does not claim it.
		w.requireFrontier(t, "dual write", 1)
		on := w.bySequence(t)
		on.requireSeqState(t, "by sequence", 1, 1, 2)
		on.readInOrder(t, 2, nil)
		on.requireSeqState(t, "after reading A", 0, 2, 0)
	})
}

// A read in the created_at order never moves the frontier over a message the
// reader's timeline still shows below it: message 2 has the lower sequence and
// the later instant.
func TestMessageSequencePostgreSQL_ALegacyOrderReadStopsBelowWhatItDidNotReach(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-01")
		w.send(t, w.app, 2, "2025-01-09")
		w.send(t, w.app, 3, "2025-01-02")
		w.requireState(t, "read 3", w.read(t, 3, nil), 0, 1, 3)
		w.requireFrontier(t, "capability off", 1)

		// The same protection with the capability on, for an old tab or a position
		// saved before the change: it did not say it reads in sequence order.
		on := w.bySequence(t)
		on.read(t, 3, nil)
		on.requireSeqState(t, "position of the old order", 2, 1, 2)
		// A timeline in sequence order showed message 2 above message 3.
		on.readInOrder(t, 3, nil)
		on.requireSeqState(t, "position of the new order", 0, 3, 0)
	})
}

// Declaring the order is not enough while the capability is off.
func TestMessageSequencePostgreSQL_TheDeclaredOrderIsIgnoredWithTheCapabilityOff(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-09")
		w.send(t, w.app, 2, "2025-01-01")
		w.readInOrder(t, 2, nil)
		w.requireFrontier(t, "capability off", 0)
	})
}

func TestMessageSequencePostgreSQL_TheFrontierRewindsRepeatedlyWhileReadSeqDoesNot(t *testing.T) {
	forEachSeqConversation(t, 5, func(t *testing.T, w unreadWorld) {
		on := w.bySequence(t)
		on.readInOrder(t, 5, nil)
		held := w.row(t)
		requireSeq(t, held, 5)
		for epoch, from := range []int{4, 2, 3} {
			state := on.unread(t, from)
			if state.UnreadEpoch != int64(epoch+1) {
				t.Fatalf("epoch = %d, want %d", state.UnreadEpoch, epoch+1)
			}
			on.requireSeqState(t, fmt.Sprintf("unread from %d", from), 6-from, int64(from-1), int64(from))
			requireSeqKept(t, "a rewind", w.row(t), held)
			// A read that started before this rewind moves nothing.
			on.readInOrder(t, 5, ptr(int64(epoch)))
			on.requireSeqState(t, "late read", 6-from, int64(from-1), int64(from))
		}
		on.readInOrder(t, 4, ptr(int64(3)))
		on.requireSeqState(t, "reading again below read_seq", 1, 4, 5)
		on.readInOrder(t, 0, ptr(int64(3)))
		on.requireSeqState(t, "mark all", 0, 5, 0)
	})
}

// With the capability off a rewind is the created_at one: everything it made
// unread stays above the frontier, whatever its sequence.
func TestMessageSequencePostgreSQL_ALegacyRewindKeepsEverythingItReopenedUnread(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-01")
		w.send(t, w.app, 2, "2025-01-09")
		w.send(t, w.app, 3, "2025-01-02")
		w.read(t, 0, nil)
		w.requireFrontier(t, "mark all", 3)
		w.unread(t, 3)
		w.requireFrontier(t, "rewind to 3, which reopens 2", 1)
		w.bySequence(t).requireSeqState(t, "by sequence", 2, 1, 2)
	})
}

func TestMessageSequencePostgreSQL_SequenceUnreadCountsOnlyEligibleMessages(t *testing.T) {
	forEachSeqConversation(t, 2, func(t *testing.T, w unreadWorld) {
		on := w.bySequence(t)
		on.requireSeqState(t, "never read", 2, 0, 1)
		on.readInOrder(t, 1, nil)
		sequenceExec(t, w.app, `UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE id = $1`, sequenceID(2))
		on.requireSeqState(t, "a deleted message", 0, 1, 0)
		sequenceExec(t, w.app, `INSERT INTO chat.messages (id, workspace_id, `+w.column+`, sender_id, body_text)
			VALUES ($1, $2, $3, $4, 'mine')`, sequenceID(3), sequenceW, w.id, sequenceUser2)
		on.requireSeqState(t, "an own message", 0, 1, 0)
		// The first unread message is the first eligible one, not frontier + 1.
		w.sendNth(t, 4)
		on.requireSeqState(t, "past both", 1, 1, 4)
	})
}

// mention writes the outbox row a send that mentions the reader writes.
func (w unreadWorld) mention(t *testing.T, n int) {
	t.Helper()
	sequenceExec(t, w.app, `INSERT INTO chat.notification_outbox (workspace_id, message_id, recipient_user_id, kind)
		VALUES ($1, $2, $3, 'mention')`, sequenceW, sequenceID(n), sequenceUser2)
}

// requireMentioned requires the count and the mentions of the answer to a write,
// if there was one, and of the sidebar.
func (w unreadWorld) requireMentioned(t *testing.T, what string, answer *domain.ConversationReadState, unread, mentions int) {
	t.Helper()
	listed, err := w.store.ReadStates(t.Context(), sequenceW, sequenceUser2)
	if err != nil {
		t.Fatalf("%s: list: %v", what, err)
	}
	states := []domain.ConversationReadState{listed[w.kind+"\x00"+w.id]}
	if answer != nil {
		states = append(states, *answer)
	}
	for _, state := range states {
		if state.UnreadCount != unread || state.UnreadMentionCount != mentions {
			t.Fatalf("%s: %d unread, %d mentions; want %d, %d", what, state.UnreadCount, state.UnreadMentionCount, unread, mentions)
		}
	}
}

// The mentions (issue #1393) follow the predicate of the unread count, whichever
// it is: message 2 is published last and dated first, message 3 is no mention.
func TestMessageSequencePostgreSQL_MentionsFollowTheUnreadPredicate(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-02")
		w.send(t, w.app, 2, "2025-01-01")
		w.send(t, w.app, 3, "2025-01-03")
		w.mention(t, 1)
		w.mention(t, 2)
		on := w.bySequence(t)
		w.requireMentioned(t, "legacy, never read", nil, 3, 2)
		on.requireMentioned(t, "by sequence, never read", nil, 3, 2)

		// Reading 1 covers 2 by date and not by sequence.
		state := w.read(t, 1, nil)
		w.requireMentioned(t, "legacy", &state, 1, 0)
		on.requireMentioned(t, "by sequence", nil, 2, 1)
		on.requireSeqState(t, "the mention is the first unread", 2, 1, 2)

		state = on.readInOrder(t, 2, nil)
		on.requireMentioned(t, "after reading the mention", &state, 1, 0)
		state = on.unread(t, 1)
		on.requireMentioned(t, "marked unread from 1", &state, 3, 2)
		// A read from before the rewind takes no mention away.
		state = on.readInOrder(t, 3, ptr(int64(0)))
		on.requireMentioned(t, "late read", &state, 3, 2)

		sequenceExec(t, w.app, `UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE id = $1`, sequenceID(1))
		on.requireMentioned(t, "a deleted mention", nil, 2, 1)
		state = on.readInOrder(t, 0, ptr(int64(1)))
		on.requireMentioned(t, "mark all", &state, 0, 0)
	})
}

// The cap bounds the count and not the first unread message (#1374 is legacy).
func TestMessageSequencePostgreSQL_FirstUnreadIsExactPastTheCountCap(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		on := w.bySequence(t)
		sent := 0
		for _, total := range []int{99, 100, 101, 250} {
			for ; sent < total; sent++ {
				w.send(t, w.app, sent+1, "2025-01-01")
			}
			on.requireSeqState(t, fmt.Sprintf("%d unread", total), min(total, domain.MaxUnreadCountCap), 0, 1)
		}
		on.readInOrder(t, 30, nil)
		on.requireSeqState(t, "220 left", domain.MaxUnreadCountCap, 30, 31)
	})
}

// Every request started before the rewinds carries epoch 0, or none and an old
// position. Whatever the interleaving, nothing the last rewind reopened is read.
func TestMessageSequencePostgreSQL_ConcurrentReadsNeverHideWhatARewindReopened(t *testing.T) {
	for _, capability := range []bool{false, true} {
		t.Run(fmt.Sprintf("capability %v", capability), func(t *testing.T) {
			forEachSeqConversation(t, 6, func(t *testing.T, w unreadWorld) {
				w.store = readSeqStore(t, w.dsn).WithSequenceUnread(capability)
				w.readInOrder(t, 2, nil)
				var wg sync.WaitGroup
				errs := make(chan error, 32)
				for n := 1; n <= 6; n++ {
					wg.Go(func() {
						_, err := w.store.MarkRead(context.Background(), sequenceW, sequenceUser2, w.kind, w.id,
							ptr(sequenceID(n)), ptr(int64(0)), true)
						errs <- err
					})
					wg.Go(func() {
						_, err := w.store.MarkUnread(context.Background(), sequenceW, sequenceUser2, w.kind, w.id, sequenceID(4))
						errs <- err
					})
				}
				wg.Wait()
				close(errs)
				requireNoErrors(t, errs)
				w.requireFrontier(t, "after the race", 3)
			})
		})
	}
}

func TestMessageSequencePostgreSQL_TheFrontierIsRefusedWithoutAccess(t *testing.T) {
	forEachSeqConversation(t, 2, func(t *testing.T, w unreadWorld) {
		on := w.bySequence(t)
		on.readInOrder(t, 1, nil)
		for _, tc := range []struct{ workspace, user, message string }{
			{sequenceW2, sequenceUser2, sequenceID(2)},                         // another workspace
			{sequenceW, "02000000-0000-0000-0000-0000000000ff", sequenceID(2)}, // not a member
			{sequenceW, sequenceUser2, sequenceID(99)},                         // no such message
		} {
			if _, err := on.store.MarkRead(t.Context(), tc.workspace, tc.user, w.kind, w.id, &tc.message, nil, true); !errors.Is(err, domain.ErrNotFound) {
				t.Fatalf("MarkRead %+v: %v, want ErrNotFound", tc, err)
			}
			if _, err := on.store.MarkUnread(t.Context(), tc.workspace, tc.user, w.kind, w.id, tc.message); !errors.Is(err, domain.ErrNotFound) {
				t.Fatalf("MarkUnread %+v: %v, want ErrNotFound", tc, err)
			}
		}
		w.requireFrontier(t, "refused writes", 1)
	})
}

// ── Seeding, divergence and the gate (scripts/db) ──────────────────────────

// seedBatch is one seeding batch, its psql variables bound: what locks the page
// after (user, conversation), and what seeds it.
func seedBatch(t *testing.T, target, user, conversation string, batch int) (lock, seed string) {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(migrationsRoot(t), "..", "scripts", "db", "seed-unread-seq-batch.sql"))
	if err != nil {
		t.Fatal(err)
	}
	lock, seed, found := strings.Cut(strings.NewReplacer(`:"target"`, target, `:'after_user'`, "'"+user+"'",
		`:'after_target'`, "'"+conversation+"'", `:'batch_size'`, fmt.Sprintf("'%d'", batch)).Replace(string(body)), "-- @seed")
	if !found {
		t.Fatal("seed-unread-seq-batch.sql lost its -- @seed marker")
	}
	return lock, seed
}

// seedUnread runs the operator's seeding batches to the end, as
// scripts/db/seed-unread-seq.sh does, and returns how many rows it left alone.
func seedUnread(t *testing.T, owner *pgx.Conn, batch int) (blocked int) {
	t.Helper()
	for _, target := range []string{"channel_id", "dm_conversation_id"} {
		user, conversation := uuid.Nil.String(), uuid.Nil.String()
		for user != "" {
			lock, seed := seedBatch(t, target, user, conversation, batch)
			var last string
			var read, seeded, left int
			if err := pgx.BeginFunc(t.Context(), owner, func(tx pgx.Tx) error {
				if _, err := tx.Exec(t.Context(), lock); err != nil {
					return err
				}
				return tx.QueryRow(t.Context(), seed).Scan(&last, &read, &seeded, &left)
			}); err != nil {
				t.Fatalf("seed %s: %v", target, err)
			}
			blocked += left
			user, conversation, _ = strings.Cut(last, " ")
		}
	}
	return blocked
}

// verifyUnread is the read-only gate, scripts/db/verify-unread-seq.sql.
func verifyUnread(t *testing.T, owner *pgx.Conn) error {
	t.Helper()
	_, err := owner.Exec(t.Context(), sequenceScript(t, "verify-unread-seq.sql"))
	if err != nil {
		sequenceExec(t, owner, "ROLLBACK")
	}
	return err
}

func setFrontier(t *testing.T, w unreadWorld, frontier *int64) {
	t.Helper()
	sequenceExec(t, w.app, `UPDATE chat.conversation_read_state SET unread_seq = $1 WHERE `+w.column+` = $2`, frontier, w.id)
}

func TestMessageSequencePostgreSQL_SeedingIsConservativeAndIdempotent(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.send(t, w.app, 1, "2025-01-01")
		w.send(t, w.app, 2, "2025-01-09")
		w.send(t, w.app, 3, "2025-01-02")
		w.read(t, 3, nil) // read_seq 3, ahead of the unread message 2
		for _, before := range []*int64{nil, ptr(int64(3))} {
			setFrontier(t, w, before)
			for range 2 {
				if blocked := seedUnread(t, owner, 1); blocked != 0 {
					t.Fatalf("blocked = %d", blocked)
				}
				w.requireFrontier(t, "seeded below the unread message", 1)
			}
		}
		// A frontier already below the candidate is never raised: that is the
		// late commit the legacy predicate hid.
		w.read(t, 0, nil)
		setFrontier(t, w, ptr(int64(1)))
		seedUnread(t, owner, 10)
		w.requireFrontier(t, "kept", 1)
		// Nothing unread: the greatest sequence of the conversation.
		setFrontier(t, w, nil)
		seedUnread(t, owner, 10)
		w.requireFrontier(t, "nothing unread", 3)
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate after seeding: %v", err)
		}
	})
}

func TestMessageSequencePostgreSQL_SeedingAnEmptyConversationOrAFutureBoundary(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		sequenceExec(t, w.app, `INSERT INTO chat.conversation_read_state (user_id, workspace_id, `+w.column+`, last_read_at)
			VALUES ($1, $2, $3, '2099-01-01')`, sequenceUser2, sequenceW, w.id)
		seedUnread(t, owner, 10)
		w.requireFrontier(t, "empty", 0)
		w.sendNth(t, 1)
		// The legacy boundary hides it until 2099; the frontier does not.
		w.bySequence(t).requireSeqState(t, "sent after seeding", 1, 0, 1)
	})
}

// A reader who lost access keeps a row, and it is seeded like any other.
func TestMessageSequencePostgreSQL_SeedingIncludesReadersWithoutAccess(t *testing.T) {
	forEachSeqConversation(t, 3, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.read(t, 2, nil)
		setFrontier(t, w, nil)
		member := `UPDATE chat.workspace_members SET status = $1 WHERE user_id = $2`
		sequenceExec(t, w.app, member, "suspended", sequenceUser2)
		seedUnread(t, owner, 10)
		sequenceExec(t, w.app, member, "active", sequenceUser2)
		w.bySequence(t).requireSeqState(t, "back", 1, 2, 3)
	})
}

// Seeding against reads and rewinds: whatever the order, no message the legacy
// predicate still calls unread is under the frontier.
func TestMessageSequencePostgreSQL_SeedingAgainstReadsAndRewinds(t *testing.T) {
	forEachSeqConversation(t, 6, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.read(t, 1, nil)
		setFrontier(t, w, nil)
		var wg sync.WaitGroup
		errs := make(chan error, 32)
		for n := 2; n <= 6; n++ {
			wg.Go(func() {
				_, err := w.store.MarkRead(context.Background(), sequenceW, sequenceUser2, w.kind, w.id, ptr(sequenceID(n)), nil, false)
				errs <- err
			})
			wg.Go(func() {
				_, err := w.store.MarkUnread(context.Background(), sequenceW, sequenceUser2, w.kind, w.id, sequenceID(n))
				errs <- err
			})
		}
		for range 5 {
			seedUnread(t, owner, 1)
		}
		wg.Wait()
		close(errs)
		requireNoErrors(t, errs)
		seedUnread(t, owner, 1)
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate after the race: %v", err)
		}
	})
}

func TestMessageSequencePostgreSQL_TheGateRefusesWhatWouldHideOrLoseMessages(t *testing.T) {
	t.Run("sequencing not activated", func(t *testing.T) {
		_, owner := sequenceSetup(t)
		sequenceMigrateUp(t, owner)
		sequenceError(t, verifyUnread(t, owner), "55000")
	})
	t.Run("history not backfilled", func(t *testing.T) {
		dsn, owner := sequenceSetup(t)
		sequenceExec(t, owner, `INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id) VALUES ($1, $2, $3, $4)`,
			sequenceID(1), sequenceW, sequenceC, sequenceUser)
		sequenceMigrateUp(t, owner)
		sequenceExec(t, owner, sequenceActivation(t))
		app := sequenceConnection(t, dsn, "nchat_app")
		sequenceExec(t, app, `INSERT INTO chat.conversation_read_state (user_id, workspace_id, channel_id, last_read_at)
			VALUES ($1, $2, $3, '2020-01-01')`, sequenceUser2, sequenceW, sequenceC)
		// The row has an unread message without a sequence: it stays unseeded.
		if blocked := seedUnread(t, owner, 10); blocked != 1 {
			t.Fatalf("blocked = %d, want 1", blocked)
		}
		sequenceError(t, verifyUnread(t, owner), "55000")

		sequenceExec(t, owner, `SELECT message_sequence_private.backfill_batch($1, $2, NULL, 100)`, sequenceW, sequenceC)
		seedUnread(t, owner, 10)
		sequenceScalar(t, app, `SELECT unread_seq FROM chat.conversation_read_state`, int64(-2))
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate after the backfill: %v", err)
		}
	})
	forEachSeqConversation(t, 3, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.read(t, 1, nil)
		// Written by a release from before 000084, after the seeding.
		setFrontier(t, w, nil)
		sequenceError(t, verifyUnread(t, owner), "55000")
		// A frontier over a message the legacy predicate calls unread.
		setFrontier(t, w, ptr(int64(2)))
		sequenceError(t, verifyUnread(t, owner), "55000")
		setFrontier(t, w, ptr(int64(1)))
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate: %v", err)
		}
	})
}

// Rollback rehearsal: the capability off again on the same release derives
// unread from the legacy claims, which kept moving, and loses nothing written.
func TestMessageSequencePostgreSQL_TurningTheCapabilityOffAgain(t *testing.T) {
	forEachSeqConversation(t, 5, func(t *testing.T, w unreadWorld) {
		on := w.bySequence(t)
		on.readInOrder(t, 4, nil)
		on.unread(t, 3)
		w.requireState(t, "off again", w.read(t, 1, nil), 1, 3, 2)
		w.requireFrontier(t, "kept", 2)
	})
}

// What was read by sequence while it was on can be unread again by date once it
// is off. Opening again then takes another seeding, which only lowers.
func TestMessageSequencePostgreSQL_OpeningAgainTakesAnotherSeeding(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.sendNthAt(t, 1, 3) // published first, dated last
		w.sendNthAt(t, 2, 1)
		on := w.bySequence(t)
		on.readInOrder(t, 2, nil)
		on.requireSeqState(t, "read while on", 0, 2, 0)

		sequenceError(t, verifyUnread(t, owner), "55000")
		if blocked := seedUnread(t, owner, 10); blocked != 0 {
			t.Fatalf("blocked = %d", blocked)
		}
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate after seeding again: %v", err)
		}
		on.requireSeqState(t, "opened again", 2, 0, 1)
	})
}

// A row inserted between the two statements of a batch, ahead of the ones it
// locked, is not in the batch: it was never locked, and what decides it can
// still change under the calculation.
func TestMessageSequencePostgreSQL_SeedingWritesOnlyTheRowsItLocked(t *testing.T) {
	forEachSeqConversation(t, 2, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.read(t, 1, nil)
		setFrontier(t, w, nil)
		lock, seed := seedBatch(t, w.column, uuid.Nil.String(), uuid.Nil.String(), 1)
		tx, err := owner.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), lock); err != nil {
			t.Fatal(err)
		}
		// A release from before 000084, for the reader that sorts first.
		sequenceExec(t, w.app, `INSERT INTO chat.conversation_read_state (user_id, workspace_id, `+w.column+`, last_read_at)
			VALUES ($1, $2, $3, '2020-01-01')`, sequenceUser, sequenceW, w.id)
		var last string
		var read, seeded, blocked int
		if err := tx.QueryRow(t.Context(), seed).Scan(&last, &read, &seeded, &blocked); err != nil {
			t.Fatal(err)
		}
		if want := sequenceUser2 + " " + w.id; last != want || read != 1 || seeded != 1 {
			t.Fatalf("seeded %q (%d read, %d seeded), want the locked row %q", last, read, seeded, want)
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		w.requireFrontier(t, "the locked row", 1)
		// The gate finds the other one, and the next run seeds it.
		sequenceError(t, verifyUnread(t, owner), "55000")
		seedUnread(t, owner, 1)
		if err := verifyUnread(t, owner); err != nil {
			t.Fatalf("gate after the next run: %v", err)
		}
	})
}

// markUnread records on the database that the capability is open or closed, as
// scripts/db/mark-unread-seq.sql does.
func markUnread(t *testing.T, owner *pgx.Conn, state string) error {
	t.Helper()
	_, err := owner.Exec(t.Context(), strings.NewReplacer(`:'state'`, "'"+state+"'", `:'approval'`, "'#1221'").
		Replace(sequenceScript(t, "mark-unread-seq.sql")))
	if err != nil {
		sequenceExec(t, owner, "ROLLBACK")
	}
	return err
}

func requireMarkUnread(t *testing.T, owner *pgx.Conn, state string) {
	t.Helper()
	if err := markUnread(t, owner, state); err != nil {
		t.Fatalf("mark %s: %v", state, err)
	}
}

// chatServicePool connects as a chat-service process does.
func chatServicePool(t *testing.T, dsn string, sequenceUnread bool) *pgxpool.Pool {
	t.Helper()
	opened, err := storage.OpenDB(t.Context(), dsn, 5, sequenceUnread)
	if err != nil {
		t.Fatal(err)
	}
	pool := opened.(*pgxpool.Pool)
	t.Cleanup(pool.Close)
	return pool
}

func waitNoChatService(t *testing.T, owner *pgx.Conn) {
	t.Helper()
	sequenceWaitUntil(t, owner, "no chat-service connected", `SELECT NOT EXISTS (SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND application_name LIKE 'chat-service unread=%')`)
}

func seedFirstBatch(t *testing.T, owner *pgx.Conn) error {
	t.Helper()
	lock, _ := seedBatch(t, "channel_id", uuid.Nil.String(), uuid.Nil.String(), 10)
	return pgx.BeginFunc(t.Context(), owner, func(tx pgx.Tx) error {
		_, err := tx.Exec(t.Context(), lock)
		return err
	})
}

func TestMessageSequencePostgreSQL_SeedingIsRefusedWhileTheCapabilityIsOpen(t *testing.T) {
	dsn, owner, _ := sequenceActivated(t)
	requireMarkUnread(t, owner, "open")
	sequenceError(t, seedFirstBatch(t, owner), "55000")

	// Recorded as closed, with a process of each kind still connected.
	requireMarkUnread(t, owner, "closed")
	chatServicePool(t, dsn, false)
	bySequence := chatServicePool(t, dsn, true)
	sequenceError(t, seedFirstBatch(t, owner), "55000")
	bySequence.Close()
	sequenceWaitUntil(t, owner, "nothing reading by sequence", `SELECT NOT EXISTS (SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND application_name = 'chat-service unread=message_seq')`)
	if err := seedFirstBatch(t, owner); err != nil {
		t.Fatalf("seed once nothing reads by sequence: %v", err)
	}
}

// The opening is not recorded while a batch is running, so none can start
// before it and finish after it.
func TestMessageSequencePostgreSQL_OpeningWaitsForTheRunningBatch(t *testing.T) {
	dsn, owner, _ := sequenceActivated(t)
	other := sequenceConnection(t, dsn, "nchat_migrator")
	lock, _ := seedBatch(t, "channel_id", uuid.Nil.String(), uuid.Nil.String(), 10)
	tx, err := owner.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), lock); err != nil {
		t.Fatal(err)
	}
	sequenceError(t, markUnread(t, other, "open"), "55P03")
	if err := tx.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	requireMarkUnread(t, other, "open")
}

// measureUnread is the gate's script asked only to measure, as closing does.
func measureUnread(t *testing.T, dsn string) (notice string, err error) {
	t.Helper()
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.RuntimeParams["client_min_messages"] = "warning"
	config.RuntimeParams["nchat.unread_measure_only"] = "on"
	config.OnNotice = func(_ *pgconn.PgConn, n *pgconn.Notice) { notice += n.Message }
	conn, err := pgx.ConnectConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	sequenceExec(t, conn, "SET ROLE nchat_migrator")
	_, err = conn.Exec(t.Context(), sequenceScript(t, "verify-unread-seq.sql"))
	return notice, err
}

// A divergence is a measure and passes; what prevents measuring does not.
func TestMessageSequencePostgreSQL_MeasuringIsNotTheGate(t *testing.T) {
	t.Run("nothing to measure", func(t *testing.T) {
		dsn, owner := sequenceSetup(t)
		sequenceMigrateUp(t, owner)
		_, err := measureUnread(t, dsn)
		sequenceError(t, err, "55000")
	})
	forEachSeqConversation(t, 3, func(t *testing.T, w unreadWorld) {
		owner := sequenceConnection(t, w.dsn, "nchat_migrator")
		w.read(t, 2, nil)
		for _, tc := range []struct {
			frontier *int64
			want     string
		}{
			{ptr(int64(0)), "unseeded: 0, unsequenced messages: 0, legacy-unread under the frontier: 0, legacy-read above the frontier: 2"},
			{ptr(int64(3)), "unseeded: 0, unsequenced messages: 0, legacy-unread under the frontier: 1, legacy-read above the frontier: 0"},
			// No frontier reads as nothing read: closing hides those too.
			{nil, "unseeded: 1, unsequenced messages: 0, legacy-unread under the frontier: 0, legacy-read above the frontier: 2"},
		} {
			setFrontier(t, w, tc.frontier)
			notice, err := measureUnread(t, w.dsn)
			if err != nil || !strings.Contains(notice, tc.want) {
				t.Fatalf("measured %q (%v), want %q", notice, err, tc.want)
			}
		}
		sequenceError(t, verifyUnread(t, owner), "55000")
	})
}

// The down is refused once the capability was ever opened, closed again or not,
// while a process that names the column is connected, and while it holds values.
func TestMessageSequencePostgreSQL_TheFrontierMigrationDoesNotGoDownInUse(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	refused := func(what string) {
		t.Helper()
		_, err := owner.Exec(t.Context(), readChatMigration(t, "000084_conversation_unread_seq.down.sql"))
		if err == nil {
			t.Fatalf("%s: the down ran", what)
		}
		sequenceError(t, err, "55000")
		sequenceExec(t, owner, "ROLLBACK")
		sequenceScalar(t, owner, `SELECT count(*) FROM pg_attribute WHERE attrelid = 'chat.conversation_read_state'::regclass
			AND attname = 'unread_seq' AND NOT attisdropped`, int64(1))
	}
	for _, sequenceUnread := range []bool{false, true} {
		pool := chatServicePool(t, dsn, sequenceUnread)
		refused(fmt.Sprintf("a process with the capability %v", sequenceUnread))
		pool.Close()
		waitNoChatService(t, owner)
	}
	seqSend(t, app, 1, "2025-01-01")
	requireMarkSeq(t, readSeqStore(t, dsn), sequenceID(1))
	refused("a frontier was written")
	sequenceExec(t, owner, `UPDATE chat.conversation_read_state SET unread_seq = NULL`)
	// Closing what was never opened records nothing.
	requireMarkUnread(t, owner, "closed")
	sequenceExec(t, owner, "BEGIN; "+sequenceDownGuard(t)+"; ROLLBACK")
	for _, state := range []string{"open", "closed"} {
		requireMarkUnread(t, owner, state)
		refused(state)
	}
}

// sequenceDownGuard is the part of the down that migrate.sh runs beforehand.
func sequenceDownGuard(t *testing.T) string {
	t.Helper()
	_, rest, _ := strings.Cut(readChatMigration(t, "000084_conversation_unread_seq.down.sql"), "-- @guard\n")
	guard, _, found := strings.Cut(rest, "-- @end-guard\n")
	if !found {
		t.Fatal("the down of 000084 lost its guard markers")
	}
	return guard
}

func TestMessageSequencePostgreSQL_TheFrontierMigrationGoesDownAndUpAgain(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	seqSend(t, app, 1, "2025-01-01")
	requireMarkSeq(t, store, sequenceID(1))
	sequenceExec(t, owner, `UPDATE chat.conversation_read_state SET unread_seq = NULL`)
	sequenceExec(t, owner, readChatMigration(t, "000084_conversation_unread_seq.down.sql"))
	if _, err := store.ReadStates(t.Context(), sequenceW, sequenceUser2); err != nil {
		t.Fatalf("the sidebar with the capability off needs 000084: %v", err)
	}
	sequenceExec(t, owner, readChatMigration(t, "000084_conversation_unread_seq.up.sql"))
	sequenceScalar(t, app, `SELECT unread_seq IS NULL AND read_seq = 1 FROM chat.conversation_read_state`, true)
}

// ── The timeline in message_seq order (ADR-0006 D-3, D-9) ──────────────────

// page lists two messages, from token ("" is the first page), and returns their
// numbers, oldest first, with the next token.
func (w unreadWorld) page(t *testing.T, store *storage.PGXMessageStore, sequenceOrder bool, token string) (numbers []int, next string) {
	t.Helper()
	var before *storage.MessageCursor
	if token != "" {
		cursor, err := storage.DecodeCursor(token)
		if err != nil {
			t.Fatalf("decode %q: %v", token, err)
		}
		before = &cursor
	}
	var result storage.ListMessagesResult
	var err error
	if w.kind == storage.ConversationReadTargetChannel {
		result, err = store.ListChannelMessages(t.Context(), storage.ListChannelMessagesInput{WorkspaceID: sequenceW,
			ChannelID: w.id, UserID: sequenceUser2, Limit: 2, BeforeCursor: before, SequenceOrder: sequenceOrder})
	} else {
		result, err = store.ListDMMessages(t.Context(), storage.ListDMMessagesInput{WorkspaceID: sequenceW,
			ConversationID: w.id, UserID: sequenceUser2, Limit: 2, BeforeCursor: before, SequenceOrder: sequenceOrder})
	}
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, message := range result.Messages {
		var n int
		if _, err := fmt.Sscanf(message.ID[len(message.ID)-12:], "%d", &n); err != nil {
			t.Fatal(err)
		}
		if bySequence := before == nil && sequenceOrder || before != nil && before.Seq != nil; (message.Seq != nil) != bySequence {
			t.Fatalf("message %d carries seq %s on a page by sequence = %v", n, fmtPtr(message.Seq), bySequence)
		}
		numbers = append(numbers, n)
	}
	if result.NextCursor != nil {
		next = storage.EncodeCursor(*result.NextCursor)
	}
	return numbers, next
}

// Every window is paged to its end in the order its first page had, whichever
// order the deployment serves by then: nothing is skipped and nothing repeats.
func TestMessageSequencePostgreSQL_PagesKeepTheOrderTheyStartedIn(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		messages := storage.NewPGXMessageStore(sequencePool(t, w.dsn))
		// Created 3, 1, 5, 2, 4; published 1 to 5.
		for n, day := range []int{2, 4, 1, 5, 3} {
			w.sendNthAt(t, n+1, day)
		}
		for _, tc := range []struct {
			startBySequence bool
			want            []int
		}{{false, []int{3, 1, 5, 2, 4}}, {true, []int{1, 2, 3, 4, 5}}} {
			for _, thenBySequence := range []bool{false, true} {
				got, token := w.page(t, messages, tc.startBySequence, "")
				for token != "" {
					var older []int
					older, token = w.page(t, messages, thenBySequence, token)
					got = append(older, got...)
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("by sequence %v then %v: %v, want %v", tc.startBySequence, thenBySequence, got, tc.want)
				}
			}
		}
	})
}

func (w unreadWorld) sendNthAt(t *testing.T, n, day int) {
	t.Helper()
	w.send(t, w.app, n, fmt.Sprintf("2025-01-%02d", day))
}

func TestMessageSequencePostgreSQL_MessageSequenceIsScopedToTheWorkspace(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	messages := storage.NewPGXMessageStore(sequencePool(t, dsn))
	seqSend(t, app, 1, "2025-01-01")
	if seq, err := messages.MessageSequence(t.Context(), sequenceW, sequenceID(1)); err != nil || seq == nil || *seq != 1 {
		t.Fatalf("sequence = %s, %v", fmtPtr(seq), err)
	}
	if _, err := messages.MessageSequence(t.Context(), sequenceW2, sequenceID(1)); err == nil {
		t.Fatal("read the sequence of another workspace's message")
	}
}

// Moved (issue #1222) covers the frontier too: a read whose legacy position and
// read_seq are already stored still moves the row when only the frontier does.
func TestMessageSequencePostgreSQL_MovedFollowsEveryClaim(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 1, "2025-01-01")
		w.send(t, w.app, 2, "2025-01-09")
		w.send(t, w.app, 3, "2025-01-02")
		on := w.bySequence(t)
		for _, step := range []struct {
			what  string
			state domain.ConversationReadState
			moved bool
		}{
			{"legacy order", on.read(t, 3, nil), true},
			{"legacy order again", on.read(t, 3, nil), false},
			{"only the frontier", on.readInOrder(t, 3, nil), true},
			{"nothing left", on.readInOrder(t, 3, nil), false},
		} {
			if step.state.Moved != step.moved {
				t.Fatalf("%s: moved = %v, want %v", step.what, step.state.Moved, step.moved)
			}
		}
	})
}
