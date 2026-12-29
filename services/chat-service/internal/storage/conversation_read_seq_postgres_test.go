package storage_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/config"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	httpapi "github.com/nicrepository/nchat/services/chat-service/internal/http"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The shadow read_seq claim (issue #1217, ADR-0006, migration 000080).
//
// TestConversationReadStatePostgreSQL_* run on the read cursor family's world
// with sequencing expanded but never activated: every message_seq is NULL.
// TestMessageSequencePostgreSQL_ReadSeq* run on the #1216 fixture, as the
// runtime role, with sequencing activated by the operator's own script. There
// the reader is sequenceUser2, a plain member, and sequenceUser sends.

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// seqClaim is one read state row: the legacy claims and the shadow one.
type seqClaim struct {
	Cursor   *string
	CursorAt *time.Time
	Boundary *time.Time
	Seq      *int64
	Advanced *time.Time
	Updated  time.Time
}

func readSeqClaim(t *testing.T, q rowQuerier, userID, column, targetID string) seqClaim {
	t.Helper()
	var c seqClaim
	if err := q.QueryRow(t.Context(), `
		SELECT cursor_message_id::text, cursor_created_at, last_read_at, read_seq, read_seq_advanced_at, updated_at
		FROM chat.conversation_read_state WHERE user_id = $1 AND `+column+` = $2`, userID, targetID).
		Scan(&c.Cursor, &c.CursorAt, &c.Boundary, &c.Seq, &c.Advanced, &c.Updated); err != nil {
		t.Fatalf("read claim of %s: %v", targetID, err)
	}
	return c
}

// String prints the values, not the pointers, so a failure shows what diverged.
func (c seqClaim) String() string {
	return fmt.Sprintf("{cursor %s at %s, boundary %s, read_seq %s at %s, updated %s}",
		fmtPtr(c.Cursor), fmtPtr(c.CursorAt), fmtPtr(c.Boundary), fmtPtr(c.Seq), fmtPtr(c.Advanced), c.Updated)
}

func fmtPtr[T any](p *T) string {
	if p == nil {
		return "NULL"
	}
	return fmt.Sprint(*p)
}

func requireSameClaim(t *testing.T, what string, got, want seqClaim) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s changed the row: %v, want %v", what, got, want)
	}
}

func requireSeq(t *testing.T, c seqClaim, want int64) {
	t.Helper()
	if c.Seq == nil || *c.Seq != want || c.Advanced == nil {
		t.Fatalf("read_seq = %s at %s, want %d with an instant", fmtPtr(c.Seq), fmtPtr(c.Advanced), want)
	}
}

// requireSeqKept fails unless got still claims want's read_seq at want's instant.
func requireSeqKept(t *testing.T, what string, got, want seqClaim) {
	t.Helper()
	if want.Seq == nil || want.Advanced == nil {
		t.Fatalf("%s: the claim before, %v, has no read_seq to keep", what, want)
	}
	requireSeq(t, got, *want.Seq)
	if !got.Advanced.Equal(*want.Advanced) {
		t.Fatalf("%s moved read_seq: %v, was %v", what, got, want)
	}
}

func requireNoSeq(t *testing.T, c seqClaim) {
	t.Helper()
	if c.Seq != nil || c.Advanced != nil {
		t.Fatalf("read_seq = %s at %s, want neither", fmtPtr(c.Seq), fmtPtr(c.Advanced))
	}
}

func requireCursor(t *testing.T, c seqClaim, want string) {
	t.Helper()
	if c.Cursor == nil || *c.Cursor != want {
		t.Fatalf("legacy cursor = %s, want %s", fmtPtr(c.Cursor), want)
	}
}

// ── Sequencing expanded, never activated ───────────────────────────────────

func TestConversationReadStatePostgreSQL_TheShadowClaimStaysEmptyWithoutSequences(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel = storage.ConversationReadTargetChannel

	requireReadThrough(t, store, channel, rsChannel, rsC2)
	first := readSeqClaim(t, pool, rsReader, "channel_id", rsChannel)
	requireCursor(t, first, rsC2)
	requireNoSeq(t, first)
	// A retry and a stale request advance neither claim: the row, updated_at
	// included, is left exactly as it was.
	requireReadThrough(t, store, channel, rsChannel, rsC2)
	requireReadThrough(t, store, channel, rsChannel, rsC1)
	requireSameClaim(t, "a retry or a stale request", readSeqClaim(t, pool, rsReader, "channel_id", rsChannel), first)

	// Mark-all moves the legacy claims exactly as before and the shadow one not
	// at all: no visible message has a sequence.
	requireReadThrough(t, store, channel, rsChannel, "")
	all := readSeqClaim(t, pool, rsReader, "channel_id", rsChannel)
	requireCursor(t, all, rsC5)
	requireNoSeq(t, all)
	requireReadThrough(t, store, storage.ConversationReadTargetDM, rsGroup, "")
	requireNoSeq(t, readSeqClaim(t, pool, rsReader, "dm_conversation_id", rsGroup))
	requireUnread(t, store, channel, rsChannel, 0)
}

// The documented rollback: with every slot back on an older release, the down
// of 000080 discards only the shadow claim, and a later up starts it empty.
func TestConversationReadStatePostgreSQL_TheShadowClaimMigrationGoesDownAndUpAgain(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel = storage.ConversationReadTargetChannel
	requireReadThrough(t, store, channel, rsChannel, rsC3)
	if _, err := pool.Exec(t.Context(), readChatMigration(t, "000080_conversation_read_seq.down.sql")); err != nil {
		t.Fatalf("down 000080: %v", err)
	}
	// Both releases read exactly what they read before, and the old one writes.
	requireUnread(t, store, channel, rsChannel, 2)
	requireOldUnread(t, pool, 3)
	oldMarkRead(t, pool, rsAfterOwn, nil)
	requireOldUnread(t, pool, 1)

	if _, err := pool.Exec(t.Context(), readChatMigration(t, "000080_conversation_read_seq.up.sql")); err != nil {
		t.Fatalf("up 000080 again: %v", err)
	}
	requireNoSeq(t, readSeqClaim(t, pool, rsReader, "channel_id", rsChannel))
	requireReadThrough(t, store, channel, rsChannel, rsC5)
	requireUnread(t, store, channel, rsChannel, 0)
	// The pair constraint is back too: a read_seq never stands without its instant.
	_, err := pool.Exec(t.Context(), `INSERT INTO chat.conversation_read_state
		(user_id, workspace_id, dm_conversation_id, last_read_at, read_seq) VALUES ($1, $2, $3, now(), 1)`,
		rsReader, rsWorkspace, rsDM)
	sequenceError(t, err, "23514")
}

const (
	rsPrivate    = "d1000000-0000-4000-8000-00000000000b"
	rsPrivateMsg = "c6000000-0000-4000-8000-000000000001"
)

// A revocation is one way the reader loses a conversation — a private
// channel, a group DM, the whole workspace (seen from a channel and from a
// DM) — with a message of it.
type revocation struct {
	name, targetType, targetID, column, messageID string
	sql                                           string
	args                                          []any
}

var revocations = []revocation{
	{"private channel membership removed", storage.ConversationReadTargetChannel, rsPrivate, "channel_id", rsPrivateMsg,
		`DELETE FROM chat.channel_members WHERE channel_id = $1 AND user_id = $2`, []any{rsPrivate, rsReader}},
	{"group DM left", storage.ConversationReadTargetDM, rsGroup, "dm_conversation_id", rsG1,
		`UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`, []any{rsGroup, rsReader}},
	{"workspace membership suspended", storage.ConversationReadTargetChannel, rsChannel, "channel_id", rsC2,
		`UPDATE chat.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2`, []any{rsWorkspace, rsReader}},
	// The DM membership itself stays active: only the workspace filter refuses.
	{"workspace membership suspended, DM", storage.ConversationReadTargetDM, rsDM, "dm_conversation_id", rsD1,
		`UPDATE chat.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2`, []any{rsWorkspace, rsReader}},
	{"workspace disabled", storage.ConversationReadTargetChannel, rsChannel, "channel_id", rsC2,
		`UPDATE chat.workspaces SET status = 'disabled' WHERE id = $1`, []any{rsWorkspace}},
	{"workspace disabled, DM", storage.ConversationReadTargetDM, rsDM, "dm_conversation_id", rsD1,
		`UPDATE chat.workspaces SET status = 'disabled' WHERE id = $1`, []any{rsWorkspace}},
}

// revocationWorld is the read cursor family's world plus a private channel the
// reader belongs to, with one message from the sender.
func revocationWorld(t *testing.T) (*pgxpool.Pool, *storage.PGXConversationReadStateStore) {
	t.Helper()
	pool, store := readStatePostgres(t)
	if _, err := pool.Exec(t.Context(), `
		WITH ch AS (
			INSERT INTO chat.channels (id, workspace_id, slug, display_name, type, is_general)
			VALUES ($1, $2, 'privado-read', 'Privado read', 'private', false) RETURNING id
		), member AS (
			INSERT INTO chat.channel_members (channel_id, user_id) SELECT id, $3 FROM ch
		)
		INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at)
		SELECT $4, $2, id, $5, 'private', '2026-07-15T10:01:00Z' FROM ch`,
		rsPrivate, rsWorkspace, rsReader, rsPrivateMsg, rsSender); err != nil {
		t.Fatalf("seed private channel: %v", err)
	}
	return pool, store
}

func TestConversationReadStatePostgreSQL_AccessRevokedBeforeTheWriteWritesNothing(t *testing.T) {
	for _, tc := range revocations {
		t.Run(tc.name, func(t *testing.T) {
			pool, store := revocationWorld(t)
			// The conversation was readable a moment ago.
			if got := unreadFor(t, store, tc.targetType, tc.targetID); got == 0 {
				t.Fatalf("unread before revocation = 0, want messages to read")
			}
			if _, err := pool.Exec(t.Context(), tc.sql, tc.args...); err != nil {
				t.Fatalf("revoke: %v", err)
			}
			tc.requireRefused(t, store)
			requireNoReadState(t, pool)

			// Nor does it move a row from before the revocation.
			before := tc.seedEarlierRow(t, pool)
			tc.requireRefused(t, store)
			requireSameClaim(t, "a refused write", readSeqClaim(t, pool, rsReader, tc.column, tc.targetID), before)
		})
	}
}

func (r revocation) requireRefused(t *testing.T, store *storage.PGXConversationReadStateStore) {
	t.Helper()
	_, err := store.MarkRead(t.Context(), rsWorkspace, rsReader, r.targetType, r.targetID, ptr(r.messageID), nil, false)
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("MarkRead after revocation: err = %v, want ErrNotFound", err)
	}
	_, err = store.MarkUnread(t.Context(), rsWorkspace, rsReader, r.targetType, r.targetID, r.messageID)
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("MarkUnread after revocation: err = %v, want ErrNotFound", err)
	}
}

// seedEarlierRow stores a read state that reading r's message would advance.
func (r revocation) seedEarlierRow(t *testing.T, pool *pgxpool.Pool) seqClaim {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `INSERT INTO chat.conversation_read_state (user_id, workspace_id, `+r.column+`, last_read_at)
		VALUES ($1, $2, $3, '2026-01-01T00:00:00Z')`, rsReader, rsWorkspace, r.targetID); err != nil {
		t.Fatalf("seed the earlier row: %v", err)
	}
	return readSeqClaim(t, pool, rsReader, r.column, r.targetID)
}

func requireNoReadState(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	var rows int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM chat.conversation_read_state WHERE user_id = $1`, rsReader).Scan(&rows); err != nil {
		t.Fatalf("count read state rows: %v", err)
	}
	if rows != 0 {
		t.Fatalf("read state rows after a refused write = %d, want 0", rows)
	}
}

// revokingPool commits a revocation on another connection right before the
// store's second statement: the interleaving where the write was authorized by
// its snapshot and the read-back is not, made deterministic.
type revokingPool struct {
	storage.Pool
	revoke func(context.Context) error
}

func (p revokingPool) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	if err := p.revoke(ctx); err != nil {
		return nil, err
	}
	return p.Pool.Query(ctx, sql, args...)
}

func TestConversationReadStatePostgreSQL_AccessRevokedBetweenTheStatementsAnswersNotFoundAndKeepsTheWrite(t *testing.T) {
	for _, tc := range revocations {
		// Upper-case hex too (SEC-01): normalizing the id must not turn the lost
		// access into a state.
		for _, spelling := range []string{tc.targetID, strings.ToUpper(tc.targetID)} {
			t.Run(tc.name+" "+spelling, func(t *testing.T) {
				pool, _ := revocationWorld(t)
				revoked := false
				store := storage.NewPGXConversationReadStateStore(revokingPool{Pool: pool, revoke: func(ctx context.Context) error {
					revoked = true
					_, err := pool.Exec(ctx, tc.sql, tc.args...)
					return err
				}})
				_, err := store.MarkRead(t.Context(), rsWorkspace, rsReader, tc.targetType, spelling, ptr(tc.messageID), nil, false)
				if !revoked || !errors.Is(err, domain.ErrNotFound) {
					t.Fatalf("MarkRead across a revocation: revoked=%v err=%v, want ErrNotFound", revoked, err)
				}
				// ErrNotFound does not undo the write its own snapshot authorized.
				requireCursor(t, readSeqClaim(t, pool, rsReader, tc.column, tc.targetID), tc.messageID)
			})
		}
	}
}

// SEC-01: the handler admits a UUID in upper-case hex, and PostgreSQL compares
// uuids by value, so such an id names the same conversation and the same row:
// the answer is that row's state, never ErrNotFound, and refusals stay refusals.
func TestConversationReadStatePostgreSQL_AnUpperCaseIDNamesTheSameConversation(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel, dm = storage.ConversationReadTargetChannel, storage.ConversationReadTargetDM
	for _, refused := range []struct{ targetType, targetID string }{{dm, rsHiddenDM}, {channel, rsOtherCh}} {
		_, err := store.MarkRead(t.Context(), rsWorkspace, rsReader, refused.targetType, strings.ToUpper(refused.targetID), nil, nil, false)
		if !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("upper-case %s %s: err = %v, want ErrNotFound", refused.targetType, refused.targetID, err)
		}
	}
	requireNoReadState(t, pool)

	for _, tc := range []struct{ targetType, targetID, column, named, newest string }{
		{channel, rsChannel, "channel_id", rsC2, rsC5},
		{dm, rsDM, "dm_conversation_id", rsD1, rsD2},
	} {
		requireUpperCaseMark(t, pool, store, tc.targetType, tc.targetID, tc.column, ptr(strings.ToUpper(tc.named)), tc.named)
		requireUpperCaseMark(t, pool, store, tc.targetType, tc.targetID, tc.column, nil, tc.newest)
	}
}

// requireUpperCaseMark marks targetID, spelled in upper case, read through
// messageID and requires the state of the one row it names, at wantCursor.
func requireUpperCaseMark(t *testing.T, pool *pgxpool.Pool, store *storage.PGXConversationReadStateStore,
	targetType, targetID, column string, messageID *string, wantCursor string,
) {
	t.Helper()
	upper := strings.ToUpper(targetID)
	if upper == targetID {
		t.Fatalf("fixture id %s has no hex letter to upper-case", targetID)
	}
	state, err := store.MarkRead(t.Context(), rsWorkspace, rsReader, targetType, upper, messageID, nil, false)
	if err != nil {
		t.Fatalf("MarkRead %s %s through %s: %v", targetType, upper, fmtPtr(messageID), err)
	}
	if point := state.ReadThrough; point == nil || point.MessageID == nil || *point.MessageID != wantCursor {
		t.Fatalf("returned read point = %+v, want the message %s", point, wantCursor)
	}
	if listed := unreadFor(t, store, targetType, targetID); state.UnreadCount != listed {
		t.Fatalf("returned unread %d, listing says %d", state.UnreadCount, listed)
	}
	requireCursor(t, readSeqClaim(t, pool, rsReader, column, targetID), wantCursor)
	var rows int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM chat.conversation_read_state WHERE user_id = $1 AND `+column+` = $2`,
		rsReader, targetID).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("read state rows for %s = %d (%v), want 1", targetID, rows, err)
	}
}

// ── Sequencing activated (#1216 fixture) ───────────────────────────────────

func readSeqStore(t *testing.T, dsn string) *storage.PGXConversationReadStateStore {
	t.Helper()
	return storage.NewPGXConversationReadStateStore(sequencePool(t, dsn))
}

func markSeq(t *testing.T, store *storage.PGXConversationReadStateStore, targetType, targetID, messageID string) error {
	t.Helper()
	var id *string
	if messageID != "" {
		id = &messageID
	}
	_, err := store.MarkRead(t.Context(), sequenceW, sequenceUser2, targetType, targetID, id, nil, false)
	return err
}

func requireMarkSeq(t *testing.T, store *storage.PGXConversationReadStateStore, messageID string) {
	t.Helper()
	if err := markSeq(t, store, storage.ConversationReadTargetChannel, sequenceC, messageID); err != nil {
		t.Fatalf("mark read through %q: %v", messageID, err)
	}
}

func channelClaim(t *testing.T, q rowQuerier) seqClaim {
	t.Helper()
	return readSeqClaim(t, q, sequenceUser2, "channel_id", sequenceC)
}

// seqSend publishes message n in sequenceC at created and returns its sequence.
func seqSend(t *testing.T, conn *pgx.Conn, n int, created string) int64 {
	t.Helper()
	seq, err := sequenceInsert(t.Context(), conn, n, sequenceW, sequenceC, "active", created)
	if err != nil || seq == nil {
		t.Fatalf("send %d: seq %v, %v", n, seq, err)
	}
	return *seq
}

func requireSeqEqual(t *testing.T, got, want int64) {
	t.Helper()
	if got != want {
		t.Fatalf("message_seq = %d, want %d", got, want)
	}
}

func TestMessageSequencePostgreSQL_ReadSeqMovesOnlyOnAStrictAdvance(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	for n := 1; n <= 3; n++ {
		requireSeqEqual(t, seqSend(t, app, n, fmt.Sprintf("2025-01-%02d", n)), int64(n))
	}

	requireMarkSeq(t, store, sequenceID(2))
	first := channelClaim(t, app)
	requireSeq(t, first, 2)
	// A retry and a stale request: nothing advances, nothing is touched.
	requireMarkSeq(t, store, sequenceID(2))
	requireMarkSeq(t, store, sequenceID(1))
	requireSameClaim(t, "a retry or a stale request", channelClaim(t, app), first)

	requireMarkSeq(t, store, sequenceID(3))
	advanced := channelClaim(t, app)
	requireSeq(t, advanced, 3)
	if !advanced.Advanced.After(*first.Advanced) {
		t.Fatalf("instant of the advance %v is not after the previous one %v", *advanced.Advanced, *first.Advanced)
	}
}

func TestMessageSequencePostgreSQL_ReadSeqResponseMatchesPersistedClaim(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	sequenceExec(t, app, `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id,created_at)
		VALUES($1,$2,$3,$4,$5)`, sequenceID(40), sequenceW, sequenceC, sequenceUser, "2025-01-01")
	sequenceMigrateUp(t, owner)
	store := readSeqStore(t, dsn)
	mark := func(id *string) domain.ConversationReadState {
		t.Helper()
		state, err := store.MarkRead(t.Context(), sequenceW, sequenceUser2, storage.ConversationReadTargetChannel, sequenceC, id, nil, false)
		if err != nil {
			t.Fatal(err)
		}
		return state
	}
	state := mark(ptr(sequenceID(40)))
	requireNoSeq(t, seqClaim{Seq: state.ReadSeq, Advanced: state.ReadSeqAdvancedAt})
	sequenceExec(t, owner, sequenceActivation(t))
	sequenceScalar(t, owner, "SELECT message_sequence_private.backfill_batch($1,$2,NULL,1)", 1, sequenceW, sequenceC)
	state = mark(ptr(sequenceID(40)))
	requireSeq(t, seqClaim{Seq: state.ReadSeq, Advanced: state.ReadSeqAdvancedAt}, -1)
	requireSeqEqual(t, seqSend(t, app, 41, "2025-01-02"), 1)
	state = mark(nil)
	claim := channelClaim(t, app)
	requireSeqKept(t, "mark-all response", seqClaim{Seq: state.ReadSeq, Advanced: state.ReadSeqAdvancedAt}, claim)
	state = mark(ptr(sequenceID(40)))
	requireSeqKept(t, "stale response", seqClaim{Seq: state.ReadSeq, Advanced: state.ReadSeqAdvancedAt}, claim)
}

// seqWorkspaces serves the fixture's workspace as the deployment's default one.
type seqWorkspaces struct{ *storage.PGXWorkspaceStore }

func (s seqWorkspaces) GetDefaultWorkspace(ctx context.Context) (domain.Workspace, error) {
	return s.GetWorkspaceByID(ctx, sequenceW)
}

// readSeqHTTP posts bodies to a read state endpoint, path being below
// /api/chat, as sequenceUser2, through the real router, service and store. Only
// the session check is a fake.
func readSeqHTTP(t *testing.T, dsn, path string) func(body string) *httptest.ResponseRecorder {
	t.Helper()
	const issuer = "read-seq-test"
	key := strings.Repeat("q", 32)
	validator, err := httpapi.NewTokenValidator(key, issuer, issuer)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": sequenceUser2, "sid": sequenceUser2, "jti": sequenceUser2, "iss": issuer, "aud": issuer,
		"iat": now.Unix(), "nbf": now.Add(-time.Minute).Unix(), "exp": now.Add(time.Hour).Unix(),
	}).SignedString([]byte(key))
	if err != nil {
		t.Fatal(err)
	}
	pool := sequencePool(t, dsn)
	svc := service.NewSidebarService(seqWorkspaces{storage.NewPGXWorkspaceStore(pool)}, storage.NewPGXChannelStore(pool),
		storage.NewPGXMemberStore(pool), storage.NewPGXDMStore(pool)).WithReadState(storage.NewPGXConversationReadStateStore(pool))
	router := httpapi.NewRouter(config.Config{ServiceName: "chat-service", Env: "test"}, nil,
		httpapi.ReadinessState{}, validator, mpTransport{}, httpapi.NewSidebarHandler(svc),
		httpapi.NewMessageHandler(nil, nil, nil), nil, nil, nil, nil, nil, nil)
	return func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/chat/"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}
}

// requireSeqBody requires a 200 whose shadow cursor is exactly the stored claim.
func requireSeqBody(t *testing.T, w *httptest.ResponseRecorder, claim seqClaim, wantSeq int64) {
	t.Helper()
	requireSeq(t, claim, wantSeq)
	var body struct {
		Data struct {
			ReadSeq           *string    `json:"read_seq"`
			ReadSeqAdvancedAt *time.Time `json:"read_seq_advanced_at"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("status %d, body %s: %v", w.Code, w.Body, err)
	}
	seq, at := body.Data.ReadSeq, body.Data.ReadSeqAdvancedAt
	if seq == nil || *seq != strconv.FormatInt(*claim.Seq, 10) || at == nil || !at.Equal(*claim.Advanced) {
		t.Fatalf("response %s, stored claim %v", w.Body, claim)
	}
}

func TestMessageSequencePostgreSQL_ReadSeqHTTPResponseMatchesTheRow(t *testing.T) {
	for _, tc := range []struct {
		conversation, column, targetID string
		send                           func(t *testing.T, app *pgx.Conn, n int, created string)
	}{
		{"channels/" + sequenceC, "channel_id", sequenceC, func(t *testing.T, app *pgx.Conn, n int, created string) {
			t.Helper()
			seqSend(t, app, n, created)
		}},
		{"dm/" + sequenceDM, "dm_conversation_id", sequenceDM, sequenceInsertDM},
	} {
		t.Run(tc.column, func(t *testing.T) {
			dsn, _, app := sequenceActivated(t)
			post := readSeqHTTP(t, dsn, tc.conversation+"/read")
			for n := 1; n <= 3; n++ {
				tc.send(t, app, n, fmt.Sprintf("2025-01-%02d", n))
			}
			requireHTTPReadsMatchTheRow(t, post, func() seqClaim {
				return readSeqClaim(t, app, sequenceUser2, tc.column, tc.targetID)
			})
		})
	}
}

// requireHTTPReadsMatchTheRow reads a conversation holding messages 1 to 3 over
// HTTP and requires every answer to be the stored row's claim.
func requireHTTPReadsMatchTheRow(t *testing.T, post func(body string) *httptest.ResponseRecorder, row func() seqClaim) {
	t.Helper()
	named := func(n int) string {
		return `{"last_read_message_id":"` + sequenceID(n) + `","read_cursor":"message"}`
	}
	w := post(named(2))
	first := row()
	requireSeqBody(t, w, first, 2)

	// A retry and a stale request answer the stored claim and leave it alone.
	for _, n := range []int{2, 1} {
		w = post(named(n))
		requireSameClaim(t, fmt.Sprintf("naming message %d again", n), row(), first)
		requireSeqBody(t, w, first, 2)
	}

	// A repeated key names two valid messages, the last one ahead: nothing moves.
	w = post(`{"last_read_message_id":"` + sequenceID(1) + `","last_read_message_id":"` + sequenceID(3) + `"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("duplicate field: status %d, body %s", w.Code, w.Body)
	}
	requireSameClaim(t, "a refused body", row(), first)

	w = post("")
	all := row()
	requireSeqBody(t, w, all, 3)
	if !all.Advanced.After(*first.Advanced) {
		t.Fatalf("instant %v did not follow the advance from %v", *all.Advanced, *first.Advanced)
	}
}

// B is created after A but published first, so the two orders disagree: each
// claim then moves on its own, and neither ever moves back.
func TestMessageSequencePostgreSQL_ReadSeqAndTheLegacyCursorAdvanceIndependently(t *testing.T) {
	const a, b = 21, 20
	setup := func(t *testing.T) (*pgx.Conn, *storage.PGXConversationReadStateStore) {
		dsn, _, app := sequenceActivated(t)
		requireSeqEqual(t, seqSend(t, app, b, "2025-01-05"), 1)
		requireSeqEqual(t, seqSend(t, app, a, "2025-01-01"), 2)
		return app, readSeqStore(t, dsn)
	}

	t.Run("only the legacy cursor advances", func(t *testing.T) {
		app, store := setup(t)
		requireMarkSeq(t, store, sequenceID(a))
		before := channelClaim(t, app)
		requireSeq(t, before, 2)
		// Shadow: unread still follows the legacy claims, which leave B unread
		// although read_seq is past B's sequence.
		requireSeqUnread(t, store, 1)

		requireMarkSeq(t, store, sequenceID(b))
		after := channelClaim(t, app)
		requireCursor(t, after, sequenceID(b))
		requireSeqKept(t, "the legacy-only advance", after, before)
	})

	t.Run("only read_seq advances", func(t *testing.T) {
		app, store := setup(t)
		requireMarkSeq(t, store, sequenceID(b))
		before := channelClaim(t, app)
		requireSeq(t, before, 1)

		requireMarkSeq(t, store, sequenceID(a))
		after := channelClaim(t, app)
		requireSeq(t, after, 2)
		if !after.Advanced.After(*before.Advanced) {
			t.Fatalf("instant %v did not follow the advance from %v", *after.Advanced, *before.Advanced)
		}
		// The legacy claims are exactly where they were: guard L kept B's own
		// instant, although A, created earlier, was the message named.
		if after.CursorAt == nil || before.CursorAt == nil || !after.CursorAt.Equal(*before.CursorAt) {
			t.Fatalf("cursor_created_at moved on a read_seq-only advance: %s, was %s", fmtPtr(after.CursorAt), fmtPtr(before.CursorAt))
		}
		after.Seq, after.Advanced, after.Updated = before.Seq, before.Advanced, before.Updated
		requireSameClaim(t, "a read_seq-only advance", after, before)
	})

	t.Run("mark-all takes the greatest sequence, not the newest message's", func(t *testing.T) {
		app, store := setup(t)
		requireMarkSeq(t, store, "")
		all := channelClaim(t, app)
		requireCursor(t, all, sequenceID(b))
		requireSeq(t, all, 2)
	})
}

// The mark-all claim is the greatest sequence of the authorized conversation
// alone: another channel of the same workspace, numbered further and written
// later, takes no part in either claim. (A withheld message cannot carry a
// sequence: activation refuses while one exists, and the guard after it.)
func TestMessageSequencePostgreSQL_ReadSeqMarkAllCountsOnlyItsConversation(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	requireSeqEqual(t, seqSend(t, app, 2, "2025-01-02"), 2)
	for n := int64(1); n <= 5; n++ {
		if seq, err := sequenceInsert(t.Context(), app, 10+int(n), sequenceW, sequenceD, "active", fmt.Sprintf("2025-02-%02d", n)); err != nil || seq == nil || *seq != n {
			t.Fatalf("send %d to the other channel: seq %s, %v", n, fmtPtr(seq), err)
		}
	}

	requireMarkSeq(t, store, "")
	all := channelClaim(t, app)
	requireCursor(t, all, sequenceID(2))
	requireSeq(t, all, 2)
	sequenceScalar(t, app, `SELECT count(*) FROM chat.conversation_read_state WHERE user_id = $1`, int64(1), sequenceUser2)
}

// The direct-conversation twin of the channel cases: both claims advance by a
// named message and by a mark-all, only strictly, and nothing else moves or
// counts: the channel already read keeps its claim, and the other channel
// gets no row.
func TestMessageSequencePostgreSQL_ReadSeqInADirectConversation(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	requireSeqEqual(t, seqSend(t, app, 10, "2025-01-01"), 1)
	requireMarkSeq(t, store, sequenceID(10))
	channel := channelClaim(t, app)
	for n := 1; n <= 3; n++ {
		sequenceInsertDM(t, app, n, fmt.Sprintf("2025-01-%02d", n))
		requireSeqEqual(t, sequenceSeq(t, app, sequenceID(n)), int64(n))
	}
	// Another channel of the workspace, numbered further and written later,
	// must take no part in the DM's mark-all.
	for n := int64(1); n <= 5; n++ {
		if seq, err := sequenceInsert(t.Context(), app, 20+int(n), sequenceW, sequenceD, "active", fmt.Sprintf("2025-02-%02d", n)); err != nil || seq == nil || *seq != n {
			t.Fatalf("send %d to the other channel: seq %s, %v", n, fmtPtr(seq), err)
		}
	}
	dmClaim := func() seqClaim { return readSeqClaim(t, app, sequenceUser2, "dm_conversation_id", sequenceDM) }
	markDM := func(messageID string) seqClaim {
		t.Helper()
		if err := markSeq(t, store, storage.ConversationReadTargetDM, sequenceDM, messageID); err != nil {
			t.Fatalf("mark the DM read through %q: %v", messageID, err)
		}
		claim := dmClaim()
		// The legacy claims stand exactly where the cursor's message puts them.
		sequenceScalar(t, app, `SELECT rs.cursor_created_at = m.created_at AND rs.last_read_at = m.created_at - interval '1 microsecond'
			FROM chat.conversation_read_state rs JOIN chat.messages m ON m.id = rs.cursor_message_id
			WHERE rs.user_id = $1 AND rs.dm_conversation_id = $2`, true, sequenceUser2, sequenceDM)
		return claim
	}

	named := markDM(sequenceID(2))
	requireCursor(t, named, sequenceID(2))
	requireSeq(t, named, 2)
	markDM(sequenceID(2))
	requireSameClaim(t, "a retry or a stale request", markDM(sequenceID(1)), named)

	all := markDM("")
	requireCursor(t, all, sequenceID(3))
	requireSeq(t, all, 3)
	if !all.Advanced.After(*named.Advanced) {
		t.Fatalf("instant %v did not follow the advance from %v", *all.Advanced, *named.Advanced)
	}
	requireSameClaim(t, "a repeated mark-all", markDM(""), all)
	requireSameClaim(t, "reading the DM", channelClaim(t, app), channel)
	sequenceScalar(t, app, `SELECT count(*) FROM chat.conversation_read_state WHERE user_id = $1`, int64(2), sequenceUser2)
}

func requireSeqUnread(t *testing.T, store *storage.PGXConversationReadStateStore, want int) {
	t.Helper()
	states, err := store.ReadStates(t.Context(), sequenceW, sequenceUser2)
	if err != nil {
		t.Fatalf("ReadStates: %v", err)
	}
	if got := states[storage.ConversationReadTargetChannel+"\x00"+sequenceC].UnreadCount; got != want {
		t.Fatalf("unread = %d, want %d", got, want)
	}
}

// History numbered newest first (-1, -2, …) after activation, new messages from
// 1: a mark-all takes the greatest sequence it can see, and anything numbered
// later is below it. Rows still unnumbered are not covered by read_seq.
func TestMessageSequencePostgreSQL_ReadSeqAcrossActivationAndBackfill(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	for n, created := range []string{"2025-01-01", "2025-01-02", "2025-01-03"} {
		sequenceExec(t, app, `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id,created_at)
			VALUES($1,$2,$3,$4,$5)`, sequenceID(40+n), sequenceW, sequenceC, sequenceUser, created)
	}
	sequenceMigrateUp(t, owner)
	store := readSeqStore(t, dsn)

	// Expanded, not activated: the legacy claims move, read_seq does not.
	requireMarkSeq(t, store, sequenceID(40))
	requireNoSeq(t, channelClaim(t, app))

	sequenceExec(t, owner, sequenceActivation(t))
	// Activated, only unnumbered history: still nothing to claim.
	requireMarkSeq(t, store, "")
	all := channelClaim(t, app)
	requireCursor(t, all, sequenceID(42))
	requireNoSeq(t, all)

	// Partial backfill: the newest history row is -1, the others unnumbered.
	const batch = "SELECT message_sequence_private.backfill_batch($1,$2,NULL,1)"
	sequenceScalar(t, owner, batch, 1, sequenceW, sequenceC)
	requireSeqEqual(t, sequenceSeq(t, app, sequenceID(42)), -1)
	requireMarkSeq(t, store, sequenceID(41)) // unnumbered: no claim
	requireNoSeq(t, channelClaim(t, app))
	requireMarkSeq(t, store, sequenceID(42)) // named history row: its negative sequence
	named := channelClaim(t, app)
	requireSeq(t, named, -1)
	requireMarkSeq(t, store, "") // no positive sequence yet: still -1, untouched
	requireSeqKept(t, "mark-all over numbered history", channelClaim(t, app), named)

	// A new message is numbered above all history; mark-all reaches it.
	requireSeqEqual(t, seqSend(t, app, 43, "2025-01-04"), 1)
	requireMarkSeq(t, store, "")
	requireSeq(t, channelClaim(t, app), 1)

	// Completing the backfill numbers the rest below what is already claimed.
	// Two rows are left, one per batch; the bound only turns a backfill that
	// never converges into a failure instead of a hang.
	backfilled := false
	for range 5 {
		var numbered int
		if err := owner.QueryRow(t.Context(), batch, sequenceW, sequenceC).Scan(&numbered); err != nil {
			t.Fatal(err)
		}
		if backfilled = numbered == 0; backfilled {
			break
		}
	}
	if !backfilled {
		t.Fatal("backfill still numbering rows after 5 batches of one, with 2 left")
	}
	sequenceScalar(t, app, `SELECT count(*) FROM chat.messages
		WHERE channel_id = $1 AND (message_seq IS NULL OR message_seq > 1)`, int64(0), sequenceC)
	requireSeq(t, channelClaim(t, app), 1)
}

func TestMessageSequencePostgreSQL_ReadSeqConcurrentWritersKeepTheGreatest(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	for n := 1; n <= 6; n++ {
		requireSeqEqual(t, seqSend(t, app, n, fmt.Sprintf("2025-01-%02d", n)), int64(n))
	}
	// No row exists yet, so the first writers race to insert it.
	var wg sync.WaitGroup
	errs := make(chan error, 24)
	for range 4 {
		for _, n := range []int{4, 1, 6, 3, 5, 2} {
			wg.Go(func() {
				id := sequenceID(n)
				_, err := store.MarkRead(context.Background(), sequenceW, sequenceUser2, storage.ConversationReadTargetChannel, sequenceC, &id, nil, false)
				errs <- err
			})
		}
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent mark read: %v", err)
		}
	}
	final := channelClaim(t, app)
	requireSeq(t, final, 6)
	requireCursor(t, final, sequenceID(6))
}

// The instant of an advance is taken once the row is locked. A writer that
// starts, waits on the lock and only then advances gets an instant after the
// lock was released; now() would give its statement's start, before that.
func TestMessageSequencePostgreSQL_ReadSeqTimesTheAdvanceAfterTheRowLock(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	requireSeqEqual(t, seqSend(t, app, 2, "2025-01-02"), 2)
	requireMarkSeq(t, store, sequenceID(1))

	blocker := sequenceConnection(t, dsn, "")
	monitor := sequenceConnection(t, dsn, "")
	sequenceExec(t, blocker, "BEGIN")
	sequenceExec(t, blocker, `SELECT 1 FROM chat.conversation_read_state
		WHERE user_id = $1 AND channel_id = $2 FOR UPDATE`, sequenceUser2, sequenceC)
	result := make(chan error, 1)
	go func() {
		id := sequenceID(2)
		_, err := store.MarkRead(context.Background(), sequenceW, sequenceUser2, storage.ConversationReadTargetChannel, sequenceC, &id, nil, false)
		result <- err
	}()
	sequenceWaitUntil(t, monitor, "the writer waits on the row lock",
		`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))`, blocker.PgConn().PID())
	var released time.Time
	if err := blocker.QueryRow(t.Context(), "SELECT clock_timestamp()").Scan(&released); err != nil {
		t.Fatal(err)
	}
	sequenceExec(t, blocker, "COMMIT")
	if err := <-result; err != nil {
		t.Fatalf("blocked writer: %v", err)
	}
	claim := channelClaim(t, app)
	requireSeq(t, claim, 2)
	if !claim.Advanced.After(released) {
		t.Fatalf("advance stamped %v, not after the lock was released at %v", *claim.Advanced, released)
	}
}

// An instant recorded before the database clock stepped back is never lowered.
func TestMessageSequencePostgreSQL_ReadSeqInstantNeverMovesBack(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	requireSeqEqual(t, seqSend(t, app, 2, "2025-01-02"), 2)
	requireMarkSeq(t, store, sequenceID(1))
	sequenceExec(t, owner, `UPDATE chat.conversation_read_state SET read_seq_advanced_at = clock_timestamp() + interval '1 day'
		WHERE user_id = $1 AND channel_id = $2`, sequenceUser2, sequenceC)
	ahead := channelClaim(t, app)

	requireMarkSeq(t, store, sequenceID(2))
	claim := channelClaim(t, app)
	requireSeq(t, claim, 2)
	if !claim.Advanced.Equal(*ahead.Advanced) {
		t.Fatalf("instant moved back from %v to %v", *ahead.Advanced, *claim.Advanced)
	}
}

// A slow transaction starts first, so its message sorts earlier by created_at,
// but is numbered after a message committed meanwhile. The legacy cursor still
// covers it (the CURRENT characterization, ADR-0006 §6); read_seq does not.
func TestMessageSequencePostgreSQL_ReadSeqDoesNotCoverALateCommit(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	const late, fast = 50, 51
	slow := sequenceConnection(t, dsn, "nchat_app")
	sequenceExec(t, slow, "BEGIN")
	sequenceExec(t, slow, "SELECT now()")
	const send = `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id) VALUES($1,$2,$3,$4)`
	sequenceExec(t, app, send, sequenceID(fast), sequenceW, sequenceC, sequenceUser)
	requireMarkSeq(t, store, sequenceID(fast))
	requireSeq(t, channelClaim(t, app), 1)

	sequenceExec(t, slow, send, sequenceID(late), sequenceW, sequenceC, sequenceUser)
	sequenceExec(t, slow, "COMMIT")
	sequenceScalar(t, app, `SELECT (SELECT (created_at, id) FROM chat.messages WHERE id = $1)
		< (SELECT (created_at, id) FROM chat.messages WHERE id = $2)`, true, sequenceID(late), sequenceID(fast))
	requireSeqEqual(t, sequenceSeq(t, app, sequenceID(late)), 2)
	requireSeq(t, channelClaim(t, app), 1)
	requireSeqUnread(t, store, 0)
}

func TestMessageSequencePostgreSQL_ReadSeqRefusalsChangeNothing(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	const private = "02000000-0000-0000-0000-000000000009"
	sequenceExec(t, owner, `INSERT INTO chat.channels(id,workspace_id,slug,display_name,type,is_general)
		VALUES($1,$2,'private','Private','private',false)`, private, sequenceW)
	sequenceExec(t, owner, `INSERT INTO chat.channel_members(channel_id,user_id) VALUES($1,$2)`, private, sequenceUser)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	for _, m := range []struct {
		n                    int
		workspace, channelID string
	}{{2, sequenceW, sequenceD}, {3, sequenceW2, sequenceC2}, {4, sequenceW, private}} {
		if _, err := sequenceInsert(t.Context(), app, m.n, m.workspace, m.channelID, "active", "2025-01-02"); err != nil {
			t.Fatalf("send %d: %v", m.n, err)
		}
	}
	sequenceInsertDM(t, app, 5, "2025-01-02")
	sequenceExec(t, owner, `UPDATE chat.dm_members SET status='left', left_at=now() WHERE conversation_id=$1 AND user_id=$2`,
		sequenceDM, sequenceUser2)
	requireMarkSeq(t, store, sequenceID(1))

	before := readStateDigest(t, owner)
	const channel, dm = storage.ConversationReadTargetChannel, storage.ConversationReadTargetDM
	for _, tc := range []struct{ name, targetType, targetID, messageID string }{
		{"message from another conversation", channel, sequenceC, sequenceID(2)},
		{"message from another workspace", channel, sequenceC, sequenceID(3)},
		{"conversation in another workspace", channel, sequenceC2, sequenceID(3)},
		{"private channel without membership", channel, private, sequenceID(4)},
		{"private channel without membership, mark all", channel, private, ""},
		{"DM without an active membership", dm, sequenceDM, sequenceID(5)},
		{"DM without an active membership, mark all", dm, sequenceDM, ""},
	} {
		if err := markSeq(t, store, tc.targetType, tc.targetID, tc.messageID); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("%s: err = %v, want ErrNotFound", tc.name, err)
		}
		if tc.messageID == "" {
			continue
		}
		if _, err := store.MarkUnread(t.Context(), sequenceW, sequenceUser2, tc.targetType, tc.targetID, tc.messageID); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("%s, unread: err = %v, want ErrNotFound", tc.name, err)
		}
	}
	sequenceScalar(t, owner, readStateSnapshot, before)
}

// readStateSnapshot digests every read state row, every column.
const readStateSnapshot = `SELECT md5(string_agg(row(s.*)::text, ',' ORDER BY s.user_id, s.channel_id, s.dm_conversation_id))
	FROM chat.conversation_read_state s`

func readStateDigest(t *testing.T, q rowQuerier) string {
	t.Helper()
	var digest string
	if err := q.QueryRow(t.Context(), readStateSnapshot).Scan(&digest); err != nil {
		t.Fatal(err)
	}
	return digest
}

// SEC-03: the reader is an active member of both workspaces, so nothing but the
// workspace filter of the authorization tells them apart. Naming one workspace
// and a conversation of the other is refused, writes nothing, and neither
// workspace lists the other's conversations.
func TestMessageSequencePostgreSQL_ReadSeqAMemberOfTwoWorkspacesCannotCrossThem(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	sequenceExec(t, owner, `INSERT INTO chat.workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')`, sequenceW2, sequenceUser2)
	sequenceExpectInsert(t, app, 2, sequenceW2, sequenceC2, 1)
	sequenceExpectInsert(t, app, 3, sequenceW2, sequenceC2, 2)
	sequenceInsertDM(t, app, 4, "2025-01-02")
	// A claim in each workspace to protect, and in A a message past it.
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	requireMarkSeq(t, store, sequenceID(1))
	const channel, dm = storage.ConversationReadTargetChannel, storage.ConversationReadTargetDM
	if _, err := store.MarkRead(t.Context(), sequenceW2, sequenceUser2, channel, sequenceC2, ptr(sequenceID(2)), nil, false); err != nil {
		t.Fatalf("read the other workspace's channel there: %v", err)
	}
	requireSeqEqual(t, seqSend(t, app, 5, "2025-01-05"), 2)
	inOther := readSeqClaim(t, app, sequenceUser2, "channel_id", sequenceC2)
	requireSeq(t, inOther, 1)
	before := readStateDigest(t, owner)

	for _, tc := range []struct{ name, workspace, targetType, targetID, messageID string }{
		{"A, a channel of B, named", sequenceW, channel, sequenceC2, sequenceID(3)},
		{"A, a channel of B, mark all", sequenceW, channel, sequenceC2, ""},
		{"B, a channel of A, named", sequenceW2, channel, sequenceC, sequenceID(5)},
		{"B, a channel of A, mark all", sequenceW2, channel, sequenceC, ""},
		{"B, a DM of A, named", sequenceW2, dm, sequenceDM, sequenceID(4)},
		{"B, a DM of A, mark all", sequenceW2, dm, sequenceDM, ""},
	} {
		var messageID *string
		if tc.messageID != "" {
			messageID = &tc.messageID
		}
		state, err := store.MarkRead(t.Context(), tc.workspace, sequenceUser2, tc.targetType, tc.targetID, messageID, nil, false)
		if !errors.Is(err, domain.ErrNotFound) || state != (domain.ConversationReadState{}) {
			t.Fatalf("%s: state %+v, err = %v, want nothing and ErrNotFound", tc.name, state, err)
		}
	}
	sequenceScalar(t, owner, readStateSnapshot, before)
	requireSameClaim(t, "the crossing attempts", readSeqClaim(t, app, sequenceUser2, "channel_id", sequenceC2), inOther)
	requireListedOnly(t, store, sequenceW, channel+"\x00"+sequenceC, channel+"\x00"+sequenceC2)
	requireListedOnly(t, store, sequenceW2, channel+"\x00"+sequenceC2, channel+"\x00"+sequenceC, dm+"\x00"+sequenceDM)
}

// requireListedOnly requires sequenceUser2's listing in workspace to hold own
// and none of foreign.
func requireListedOnly(t *testing.T, store *storage.PGXConversationReadStateStore, workspace, own string, foreign ...string) {
	t.Helper()
	states, err := store.ReadStates(t.Context(), workspace, sequenceUser2)
	if err != nil {
		t.Fatalf("ReadStates in %s: %v", workspace, err)
	}
	if _, ok := states[own]; !ok {
		t.Fatalf("listing in %s lacks its own %q", workspace, own)
	}
	for _, key := range foreign {
		if _, ok := states[key]; ok {
			t.Fatalf("listing in %s holds the other workspace's %q", workspace, key)
		}
	}
}

// The release before #1217 keeps writing the legacy boundary; read_seq is not
// its to touch, and the shadow claim keeps advancing around it.
func TestMessageSequencePostgreSQL_ReadSeqIgnoresTheOldWriter(t *testing.T) {
	dsn, _, app := sequenceActivated(t)
	store := readSeqStore(t, dsn)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	requireSeqEqual(t, seqSend(t, app, 2, "2025-01-02"), 2)
	oldWrite := func(at string) {
		t.Helper()
		sequenceExec(t, app, oldWriter, sequenceUser2, sequenceW, sequenceC, nil, at)
	}

	requireMarkSeq(t, store, sequenceID(1))
	first := channelClaim(t, app)
	requireSeq(t, first, 1)
	oldWrite("2025-01-03")
	requireSeqKept(t, "the old writer", channelClaim(t, app), first)
	requireMarkSeq(t, store, sequenceID(2))
	second := channelClaim(t, app)
	requireSeq(t, second, 2)
	oldWrite("2025-01-04")
	requireSeqKept(t, "the old writer", channelClaim(t, app), second)
}

// H3 with sequencing activated: the write its own snapshot authorized persists
// both claims although the answer is ErrNotFound.
func TestMessageSequencePostgreSQL_ReadSeqAccessRevokedBetweenTheStatementsKeepsTheWrite(t *testing.T) {
	dsn, owner, app := sequenceActivated(t)
	requireSeqEqual(t, seqSend(t, app, 1, "2025-01-01"), 1)
	revoked := false
	store := storage.NewPGXConversationReadStateStore(revokingPool{Pool: sequencePool(t, dsn), revoke: func(ctx context.Context) error {
		revoked = true
		_, err := owner.Exec(ctx, `UPDATE chat.workspace_members SET status = 'suspended'
			WHERE workspace_id = $1 AND user_id = $2`, sequenceW, sequenceUser2)
		return err
	}})
	if err := markSeq(t, store, storage.ConversationReadTargetChannel, sequenceC, sequenceID(1)); !revoked || !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("MarkRead across a revocation: revoked=%v err=%v, want ErrNotFound", revoked, err)
	}
	kept := channelClaim(t, app)
	requireCursor(t, kept, sequenceID(1))
	requireSeq(t, kept, 1)
}
