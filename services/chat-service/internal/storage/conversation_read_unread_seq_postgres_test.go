package storage_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The cumulative cursor (#1217, #1218) against a manual mark-as-unread (#1316):
// the rewind moves the legacy claims back under a new unread_epoch, and read_seq
// with its instant never moves back.

// seqConversation is one conversation of the #1216 fixture sequenceUser2 reads
// and sequenceUser writes in.
type seqConversation struct {
	kind, id, column, path string
	send                   func(t *testing.T, app *pgx.Conn, n int, created string)
}

var seqConversations = []seqConversation{
	{storage.ConversationReadTargetChannel, sequenceC, "channel_id", "channels/" + sequenceC,
		func(t *testing.T, app *pgx.Conn, n int, created string) {
			t.Helper()
			seqSend(t, app, n, created)
		}},
	{storage.ConversationReadTargetDM, sequenceDM, "dm_conversation_id", "dm/" + sequenceDM, sequenceInsertDM},
}

// unreadWorld is a conversation holding messages 1 to count, sequenced alike.
type unreadWorld struct {
	seqConversation
	store *storage.PGXConversationReadStateStore
	app   *pgx.Conn
	dsn   string
}

func forEachSeqConversation(t *testing.T, count int, test func(t *testing.T, w unreadWorld)) {
	t.Helper()
	for _, c := range seqConversations {
		t.Run(c.kind, func(t *testing.T) {
			dsn, _, app := sequenceActivated(t)
			w := unreadWorld{seqConversation: c, store: readSeqStore(t, dsn), app: app, dsn: dsn}
			for n := 1; n <= count; n++ {
				w.sendNth(t, n)
			}
			test(t, w)
		})
	}
}

func (w unreadWorld) sendNth(t *testing.T, n int) {
	t.Helper()
	w.send(t, w.app, n, fmt.Sprintf("2025-01-%02d", n))
}

func (w unreadWorld) row(t *testing.T) seqClaim {
	t.Helper()
	return readSeqClaim(t, w.app, sequenceUser2, w.column, w.id)
}

// read marks message n read (0 is the whole conversation) under epoch (nil is a
// client that knows none).
func (w unreadWorld) read(t *testing.T, n int, epoch *int64) domain.ConversationReadState {
	t.Helper()
	var id *string
	if n != 0 {
		id = ptr(sequenceID(n))
	}
	state, err := w.store.MarkRead(t.Context(), sequenceW, sequenceUser2, w.kind, w.id, id, epoch, false)
	if err != nil {
		t.Fatalf("mark read through %d: %v", n, err)
	}
	return state
}

func (w unreadWorld) unread(t *testing.T, n int) domain.ConversationReadState {
	t.Helper()
	state, err := w.store.MarkUnread(t.Context(), sequenceW, sequenceUser2, w.kind, w.id, sequenceID(n))
	if err != nil {
		t.Fatalf("mark unread from %d: %v", n, err)
	}
	return state
}

// requireState requires an answer's epoch, count and read point — message
// through, or no message when it is 0 — and that the sidebar says the same.
func (w unreadWorld) requireState(t *testing.T, what string, got domain.ConversationReadState, epoch int64, unread, through int) {
	t.Helper()
	listed, err := w.store.ReadStates(t.Context(), sequenceW, sequenceUser2)
	if err != nil {
		t.Fatalf("%s: list: %v", what, err)
	}
	for source, state := range map[string]domain.ConversationReadState{"answer": got, "sidebar": listed[w.kind+"\x00"+w.id]} {
		var want *string
		if through != 0 {
			want = ptr(sequenceID(through))
		}
		if state.UnreadEpoch != epoch || state.UnreadCount != unread ||
			state.ReadThrough == nil || !reflect.DeepEqual(state.ReadThrough.MessageID, want) {
			t.Fatalf("%s: %s = %+v (read through %+v), want epoch %d, %d unread, through message %d",
				what, source, state, state.ReadThrough, epoch, unread, through)
		}
	}
}

func shadowOf(state domain.ConversationReadState) seqClaim {
	return seqClaim{Seq: state.ReadSeq, Advanced: state.ReadSeqAdvancedAt}
}

func TestMessageSequencePostgreSQL_MarkUnreadRewindsTheLegacyClaimsAndKeepsReadSeq(t *testing.T) {
	forEachSeqConversation(t, 5, func(t *testing.T, w unreadWorld) {
		w.requireState(t, "read all", w.read(t, 5, nil), 0, 0, 5)
		held := w.row(t)
		requireSeq(t, held, 5)

		// Read, then unread; the retry rewinds to the same point.
		for epoch := int64(1); epoch <= 2; epoch++ {
			state := w.unread(t, 3)
			w.requireState(t, "unread from 3", state, epoch, 3, 2)
			requireNoSeq(t, shadowOf(state)) // not part of this answer
			requireSeqKept(t, "a mark-as-unread", w.row(t), held)
		}

		// A read of an older epoch, and an old cursor with no epoch at all, move
		// nothing: not one column, read_seq's instant included.
		rewound := w.row(t)
		for _, late := range []struct {
			n     int
			epoch *int64
		}{{5, ptr(int64(1))}, {0, ptr(int64(0))}, {1, nil}, {2, ptr(int64(2))}} {
			state := w.read(t, late.n, late.epoch)
			w.requireState(t, "late read", state, 2, 3, 2)
			requireSeqKept(t, "the answer to a late read", shadowOf(state), held)
			requireSameClaim(t, "a late read", w.row(t), rewound)
		}

		// Unread, then read: the legacy cursor advances again, and read_seq,
		// already past it, stays where it was.
		current := ptr(int64(2))
		w.requireState(t, "read 4", w.read(t, 4, current), 2, 1, 4)
		requireSeqKept(t, "reading below read_seq", w.row(t), held)
		again := w.row(t)
		w.requireState(t, "read 4 again", w.read(t, 4, current), 2, 1, 4)
		requireSameClaim(t, "a retried read", w.row(t), again)
		// A client older than #1316 names no epoch and still reads forward.
		w.requireState(t, "read 5 without an epoch", w.read(t, 5, nil), 2, 0, 5)
		requireSeqKept(t, "reading up to read_seq", w.row(t), held)

		w.sendNth(t, 6)
		w.requireState(t, "read all again", w.read(t, 0, current), 2, 0, 6)
		advanced := w.row(t)
		requireSeq(t, advanced, 6)
		if !advanced.Advanced.After(*held.Advanced) {
			t.Fatalf("instant %v did not follow %v", *advanced.Advanced, *held.Advanced)
		}

		w.requireState(t, "unread from the first", w.unread(t, 1), 3, 6, 0)
		requireSeqKept(t, "unread from the first message", w.row(t), advanced)
	})
}

// The epoch guard where (created_at, id) and message_seq disagree, so that a
// read can advance either claim without the other. Messages 1 to 4 are sent in
// that order, their sequence; the timeline shows them as 1, 3, 4, 2.
func TestMessageSequencePostgreSQL_TheEpochGuardsBothClaimsWhenTheOrdersDiverge(t *testing.T) {
	forEachSeqConversation(t, 1, func(t *testing.T, w unreadWorld) {
		w.send(t, w.app, 2, "2025-01-04")
		w.send(t, w.app, 3, "2025-01-02")
		w.send(t, w.app, 4, "2025-01-03")

		w.requireState(t, "read 2, last in the timeline", w.read(t, 2, nil), 0, 0, 2)
		held := w.row(t)
		requireSeq(t, held, 2)
		w.requireState(t, "unread from 3", w.unread(t, 3), 1, 3, 1)
		requireSeqKept(t, "a mark-as-unread", w.row(t), held)

		// Under another epoch, older or newer, nothing moves: 2 would advance the
		// legacy cursor alone, 3, 4 and the whole conversation both claims.
		w.requireRefused(t, []int{2, 3, 4, 0}, []int64{0, 2}, 1, 3, 1)

		// The current epoch: 2 advances the legacy cursor and not read_seq.
		w.requireState(t, "read 2", w.read(t, 2, ptr(int64(1))), 1, 0, 2)
		legacyOnly := w.row(t)
		requireCursor(t, legacyOnly, sequenceID(2))
		requireSeqKept(t, "advancing the legacy cursor alone", legacyOnly, held)

		// Now 3 and 4 would advance read_seq alone, which the guard also refuses.
		w.requireRefused(t, []int{3, 4, 0}, []int64{0, 2}, 1, 0, 2)
		w.requireState(t, "read 3", w.read(t, 3, ptr(int64(1))), 1, 0, 2)
		seqOnly := w.row(t)
		requireSeq(t, seqOnly, 3)
		if !seqOnly.Advanced.After(*held.Advanced) {
			t.Fatalf("instant %v did not follow %v", *seqOnly.Advanced, *held.Advanced)
		}
		want := legacyOnly
		want.Seq, want.Advanced, want.Updated = seqOnly.Seq, seqOnly.Advanced, seqOnly.Updated
		requireSameClaim(t, "advancing read_seq alone", seqOnly, want)

		// A second rewind, to a point behind read_seq, then one read past both.
		w.requireState(t, "unread from 4", w.unread(t, 4), 2, 2, 3)
		requireSeqKept(t, "a second mark-as-unread", w.row(t), seqOnly)
		w.requireState(t, "read 4", w.read(t, 4, ptr(int64(2))), 2, 1, 4)
		requireSeq(t, w.row(t), 4)
	})
}

// requireRefused reads each message under each epoch and requires the state it
// answers to be the given one, and the row not to change in any column.
func (w unreadWorld) requireRefused(t *testing.T, messages []int, epochs []int64, epoch int64, unread, through int) {
	t.Helper()
	before := w.row(t)
	for _, other := range epochs {
		for _, n := range messages {
			what := fmt.Sprintf("read %d under epoch %d", n, other)
			state := w.read(t, n, &other)
			w.requireState(t, what, state, epoch, unread, through)
			requireSeqKept(t, what, shadowOf(state), before)
			requireSameClaim(t, what, w.row(t), before)
		}
	}
}

// A conversation marked unread before it was ever read holds no read_seq: the
// rewind invents none, a read of the epoch before it is refused, and the first
// accepted read is the first advance.
func TestMessageSequencePostgreSQL_MarkUnreadBeforeAnyReadClaimsNoSequence(t *testing.T) {
	forEachSeqConversation(t, 3, func(t *testing.T, w unreadWorld) {
		w.requireState(t, "unread from 2", w.unread(t, 2), 1, 2, 1)
		requireNoSeq(t, w.row(t))
		state := w.read(t, 3, ptr(int64(0)))
		w.requireState(t, "read of the older epoch", state, 1, 2, 1)
		requireNoSeq(t, shadowOf(state))
		requireNoSeq(t, w.row(t))
		w.requireState(t, "read of the current epoch", w.read(t, 3, ptr(int64(1))), 1, 0, 3)
		requireSeq(t, w.row(t), 3)
	})
}

// Every read below was started before any mark-as-unread, so carries epoch 0:
// whatever the interleaving, each one either lands before the first rewind or is
// refused, and the rewind stands. read_seq only ever grows, in every answer.
func TestMessageSequencePostgreSQL_ConcurrentReadsAndUnreadsKeepBothClaims(t *testing.T) {
	forEachSeqConversation(t, 6, func(t *testing.T, w unreadWorld) {
		w.read(t, 2, nil)
		before := w.row(t)
		const rewinds = 4
		var wg sync.WaitGroup
		errs := make(chan error, 16)
		for range 4 {
			wg.Go(func() { errs <- w.readWithoutGoingBack(before) })
		}
		for range rewinds {
			wg.Go(func() {
				_, err := w.store.MarkUnread(context.Background(), sequenceW, sequenceUser2, w.kind, w.id, sequenceID(4))
				errs <- err
			})
		}
		wg.Wait()
		close(errs)
		requireNoErrors(t, errs)
		w.requireState(t, "after the race", w.read(t, 6, ptr(int64(0))), rewinds, 3, 3)
		if after := w.row(t); *after.Seq < *before.Seq || after.Advanced.Before(*before.Advanced) {
			t.Fatalf("read_seq moved back: %v, was %v", after, before)
		}
	})
}

func requireNoErrors(t *testing.T, errs <-chan error) {
	t.Helper()
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
}

// readWithoutGoingBack reads messages 1 to 6 under epoch 0, out of order, and
// fails if an answer's read_seq or its instant is behind the one before it.
func (w unreadWorld) readWithoutGoingBack(last seqClaim) error {
	epoch := int64(0)
	for _, n := range []int{3, 6, 1, 5, 4, 2} {
		state, err := w.store.MarkRead(context.Background(), sequenceW, sequenceUser2, w.kind, w.id, ptr(sequenceID(n)), &epoch, false)
		if err != nil {
			return err
		}
		got := shadowOf(state)
		if got.Seq == nil || *got.Seq < *last.Seq || got.Advanced.Before(*last.Advanced) {
			return fmt.Errorf("read_seq moved back: %v, was %v", got, last)
		}
		last = got
	}
	return nil
}

func TestMessageSequencePostgreSQL_MarkUnreadHTTPKeepsBothContracts(t *testing.T) {
	forEachSeqConversation(t, 3, func(t *testing.T, w unreadWorld) {
		read, unread := readSeqHTTP(t, w.dsn, w.path+"/read"), readSeqHTTP(t, w.dsn, w.path+"/unread")
		through3 := `"last_read_message_id":"` + sequenceID(3) + `","read_cursor":"message"`
		response := read(`{` + through3 + `}`)
		held := w.row(t)
		requireSeqBody(t, response, held, 3)

		response = unread(`{"message_id":"` + sequenceID(2) + `"}`)
		requireReadState(t, response, 1, 2, "unread_count", "unread_mention_count", "read_through", "unread_epoch")
		rewound := w.row(t)
		requireSeqKept(t, "POST …/unread", rewound, held)

		// The reader's own late read: 200, the rewound state, and nothing moved.
		response = read(`{` + through3 + `,"unread_epoch":0}`)
		requireReadState(t, response, 1, 2, "unread_count", "unread_mention_count", "read_through", "unread_epoch", "read_seq", "read_seq_advanced_at")
		requireSeqBody(t, response, held, 3)

		for body, status := range map[string]int{
			`{"message_id":"` + sequenceID(99) + `"}`: http.StatusNotFound,
			`{"message_id":null}`:                     http.StatusBadRequest,
			`{}`:                                      http.StatusBadRequest,
			``:                                        http.StatusBadRequest,
		} {
			if response = unread(body); response.Code != status {
				t.Fatalf("unread %s: status %d, want %d", body, response.Code, status)
			}
		}
		if response = read(`{` + through3 + `,"unread_epoch":1,"unread_epoch":1}`); response.Code != http.StatusBadRequest {
			t.Fatalf("repeated epoch: status %d", response.Code)
		}
		requireSameClaim(t, "a refused request", w.row(t), rewound)
	})
}

// requireReadState requires a 200 with exactly these fields, epoch and count.
func requireReadState(t *testing.T, w *httptest.ResponseRecorder, epoch, unread float64, fields ...string) {
	t.Helper()
	var body struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("status %d, body %s: %v", w.Code, w.Body, err)
	}
	for field := range body.Data {
		if !slices.Contains(fields, field) {
			t.Fatalf("unexpected field %q in %s", field, w.Body)
		}
	}
	if len(body.Data) != len(fields) || body.Data["unread_epoch"] != epoch || body.Data["unread_count"] != unread {
		t.Fatalf("body %s, want epoch %v, %v unread and the fields %v", w.Body, epoch, unread, fields)
	}
}

// A withheld message of someone else, one that does not exist and one of another
// conversation are the same ErrNotFound, and the state stays as it was.
func TestConversationReadStatePostgreSQL_MarkUnreadRefusesWhatTheReaderCannotSee(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel, dm = storage.ConversationReadTargetChannel, storage.ConversationReadTargetDM
	requireReadThrough(t, store, channel, rsChannel, rsC5)
	requireReadThrough(t, store, dm, rsDM, rsD2)
	withheld := map[string]string{}
	for _, c := range []struct{ kind, column, id string }{{channel, "channel_id", rsChannel}, {dm, "dm_conversation_id", rsDM}} {
		var id string
		if err := pool.QueryRow(t.Context(), `INSERT INTO chat.messages (workspace_id, `+c.column+`, sender_id, body_text, status)
			VALUES ($1, $2, $3, 'withheld', 'pending_link_scan') RETURNING id::text`, rsWorkspace, c.id, rsSender).Scan(&id); err != nil {
			t.Fatalf("send a withheld message: %v", err)
		}
		withheld[c.kind] = id
	}
	before := readStateDigest(t, pool)
	const missing = "c9000000-0000-4000-8000-00000000dead"
	for _, tc := range []struct{ kind, id, messageID string }{
		{channel, rsChannel, withheld[channel]}, {dm, rsDM, withheld[dm]},
		{channel, rsChannel, missing}, {dm, rsDM, missing},
		{channel, rsChannel, rsD1}, {dm, rsDM, rsC1},
	} {
		if _, err := store.MarkUnread(t.Context(), rsWorkspace, rsReader, tc.kind, tc.id, tc.messageID); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("unread %s from %s: err = %v, want ErrNotFound", tc.kind, tc.messageID, err)
		}
	}
	if after := readStateDigest(t, pool); after != before {
		t.Fatal("a refused mark-as-unread changed a read state")
	}
}

// A mark-as-unread names no shadow column, like the sidebar, so neither depends
// on migration 000080.
func TestConversationReadStatePostgreSQL_MarkUnreadWorksWithoutTheShadowColumns(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel = storage.ConversationReadTargetChannel
	requireReadThrough(t, store, channel, rsChannel, rsC5)
	if _, err := pool.Exec(t.Context(), readChatMigration(t, "000080_conversation_read_seq.down.sql")); err != nil {
		t.Fatalf("down 000080: %v", err)
	}
	state, err := store.MarkUnread(t.Context(), rsWorkspace, rsReader, channel, rsChannel, rsC4)
	if err != nil || state.UnreadEpoch != 1 || state.UnreadCount != 2 {
		t.Fatalf("MarkUnread without 000080 = %+v, %v", state, err)
	}
	requireUnread(t, store, channel, rsChannel, 2)
}
