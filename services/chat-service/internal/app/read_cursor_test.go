package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/nicrepository/nchat/services/chat-service/internal/config"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
	"github.com/nicrepository/nchat/services/chat-service/internal/ws"
	"github.com/nicrepository/nchat/services/chat-service/internal/wsutil"
)

const (
	readTestReader  = "03000000-0000-4000-8000-000000000001"
	readTestOther   = "03000000-0000-4000-8000-000000000002"
	readTestChannel = "03000000-0000-4000-8000-000000000003"
	readTestMessage = "03000000-0000-4000-8000-000000000004"
)

var (
	errReadTestSQL = errors.New("statement not stubbed")
	readTestAt     = time.Date(2026, 7, 15, 10, 3, 0, 0, time.UTC)
)

// readStatePool is a database holding one read cursor: a read moves it unless
// it is already there, and a mark-as-unread moves it back and raises the epoch.
// Every statement it does not know fails, which the workers and presence log.
type readStatePool struct {
	mu    sync.Mutex
	read  bool
	epoch int64
}

func (*readStatePool) Begin(context.Context) (pgx.Tx, error) { return nil, errReadTestSQL }

func (*readStatePool) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errReadTestSQL
}

func (p *readStatePool) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if !strings.Contains(sql, "rs.unread_epoch") {
		return nil, errReadTestSQL
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return &readStateRow{read: p.read, epoch: p.epoch}, nil
}

func (p *readStatePool) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	return readTestRow(func(dest ...any) error {
		switch {
		case strings.Contains(sql, "INSERT INTO chat.conversation_read_state "):
			p.write(dest)
		case strings.Contains(sql, "active_session"):
			*dest[0].(*bool) = true
		case strings.Contains(sql, "FROM chat.workspaces"), strings.Contains(sql, "FROM chat.workspace_members wm"):
			// Both have the id first and the status fourth.
			*dest[0].(*string), *dest[3].(*string) = exposureTestID, "active"
		default:
			return errReadTestSQL
		}
		return nil
	})
}

// write answers allowed and resolved, and for a read also whether it moved.
func (p *readStatePool) write(dest []any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	*dest[0].(*bool), *dest[1].(*bool) = true, true
	if len(dest) == 3 {
		*dest[2].(*bool) = !p.read
		p.read = true
		return
	}
	p.read = false
	p.epoch++
}

type readTestRow func(dest ...any) error

func (r readTestRow) Scan(dest ...any) error { return r(dest...) }

type readStateRow struct {
	pgx.Rows
	read, done bool
	epoch      int64
}

func (r *readStateRow) Next() bool { first := !r.done; r.done = true; return first }
func (*readStateRow) Err() error   { return nil }
func (*readStateRow) Close()       {}

func (r *readStateRow) Scan(dest ...any) error {
	*dest[0].(*string), *dest[1].(*string) = "channel", readTestChannel
	*dest[5].(*int64) = r.epoch
	if r.read {
		at, id := readTestAt, readTestMessage
		*dest[3].(**time.Time), *dest[4].(**string) = &at, &id
	}
	return nil
}

func readTestToken(t *testing.T, secret, userID, sessionID string) string {
	t.Helper()
	now := time.Now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": userID, "sid": sessionID, "iss": "nchat-auth", "aud": "nchat-api", "jti": sessionID,
		"iat": now.Unix(), "nbf": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	}).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	return token
}

// openReadSession opens a session's WebSocket and returns the read events it
// receives, once the hub has registered it.
func openReadSession(t *testing.T, serverURL, token string) <-chan ws.Event {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(serverURL, "http")+"/api/chat/ws",
		&websocket.DialOptions{Subprotocols: []string{token, wsutil.NegotiatedSubprotocol}})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("open session: %v", err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	events := make(chan ws.Event, 32)
	go func() {
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			var evt ws.Event
			if json.Unmarshal(data, &evt) != nil {
				continue
			}
			switch evt.Type {
			case ws.EventTypeConversationRead, ws.EventTypeConversationUnread, ws.EventTypeReadCursorUpdated:
				events <- evt
			}
		}
	}()
	// The server answers a ping from its read loop, which starts after the
	// registration; the handshake alone completes before it.
	if err := conn.Ping(ctx); err != nil {
		t.Fatalf("wait for the session: %v", err)
	}
	return events
}

func requireReadEvents(t *testing.T, session string, events <-chan ws.Event, userID string, want ...ws.EventType) []ws.Event {
	t.Helper()
	got := make([]ws.Event, 0, len(want))
	for _, eventType := range want {
		select {
		case evt := <-events:
			if evt.Type != eventType || evt.RecipientUserID != userID || evt.WorkspaceID != exposureTestID ||
				evt.TargetType != ws.TargetTypeChannel || evt.TargetID != readTestChannel {
				t.Fatalf("%s: got %+v, want %s for %s", session, evt, eventType, userID)
			}
			got = append(got, evt)
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: %s was not delivered", session, eventType)
		}
	}
	return got
}

// The publisher needs the hub, which New builds after the message handlers:
// wired there, no read was ever announced (issue #1222). Nothing here may wire
// it by hand, because the order New uses is what is under test.
func TestNew_ReadsReachTheReadersOtherSessionsAndNobodyElse(t *testing.T) {
	stubOpenDB(t, func(context.Context, string, int, bool, *slog.Logger) (storage.Pool, error) {
		return &readStatePool{}, nil
	})
	secret := strings.Repeat("a", 32)
	a := newTestApp(t, config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5,
		DatabaseURL: "postgres://stubbed", DBConnectTimeoutSeconds: 1, AuthJWTHMACSecret: secret,
		AuthJWTIssuer: "nchat-auth", AuthJWTAudience: "nchat-api"})
	srv := httptest.NewServer(a.Handler)
	t.Cleanup(srv.Close)

	readerToken := readTestToken(t, secret, readTestReader, "03000000-0000-4000-8000-0000000000a1")
	otherToken := readTestToken(t, secret, readTestOther, "03000000-0000-4000-8000-0000000000b1")
	second := openReadSession(t, srv.URL,
		readTestToken(t, secret, readTestReader, "03000000-0000-4000-8000-0000000000a2"))
	other := openReadSession(t, srv.URL, otherToken)

	post := func(token, action, body string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/chat/channels/"+readTestChannel+"/"+action, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		a.Handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", action, rec.Code, rec.Body)
		}
	}
	read := `{"last_read_message_id":"` + readTestMessage + `","read_cursor":"message"}`

	post(readerToken, "read", read)
	moved := requireReadEvents(t, "second session", second, readTestReader,
		ws.EventTypeConversationRead, ws.EventTypeReadCursorUpdated)
	cursor := moved[1].ReadCursor
	if cursor == nil || cursor.UnreadEpoch != 0 || cursor.ReadThrough == nil || cursor.ReadThrough.MessageID == nil ||
		*cursor.ReadThrough.MessageID != readTestMessage || !cursor.ReadThrough.CreatedAt.Equal(readTestAt) {
		t.Fatalf("position after the read: %+v", cursor)
	}

	// The same read again moves nothing: only the legacy event, so the next
	// thing after it is the mark-as-unread.
	post(readerToken, "read", read)
	post(readerToken, "unread", `{"message_id":"`+readTestMessage+`"}`)
	rewound := requireReadEvents(t, "second session", second, readTestReader,
		ws.EventTypeConversationRead, ws.EventTypeConversationUnread, ws.EventTypeReadCursorUpdated)
	if cursor := rewound[2].ReadCursor; cursor == nil || cursor.UnreadEpoch != 1 || cursor.ReadThrough != nil {
		t.Fatalf("position after the mark-as-unread: %+v", cursor)
	}

	// A session's events are in order, so if the first ones the other user gets
	// are their own, none of the reader's came before.
	post(otherToken, "read", read)
	requireReadEvents(t, "other user", other, readTestOther,
		ws.EventTypeConversationRead, ws.EventTypeReadCursorUpdated)
}
