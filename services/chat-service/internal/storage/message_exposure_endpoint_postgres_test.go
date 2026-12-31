package storage_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/config"
	httpapi "github.com/nicrepository/nchat/services/chat-service/internal/http"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// POST …/exposures end to end (issue #1364, E3): the router, the real session
// check, the sidebar that hands out the context and the statement that spends it.

const (
	endpointSecret   = "exposure-endpoint-test-secret-0123456789"
	endpointSession2 = "02000000-0000-0000-0000-000000000024"
)

type countedSignals struct {
	mu sync.Mutex
	n  int
}

func (c *countedSignals) InvalidateReadCounts(_, _, _ string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.n++
}

type exposureEndpoint struct {
	exposureWorld
	router  http.Handler
	signals *countedSignals
}

func newExposureEndpoint(t *testing.T, w exposureWorld) exposureEndpoint {
	t.Helper()
	// The migrations seed a default workspace; the fixture's takes its place.
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET slug = 'seeded' WHERE slug = 'default'`)
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET slug = 'default' WHERE id = $1`, sequenceW)
	validator, err := httpapi.NewTokenValidator(endpointSecret, "nchat", "nchat")
	if err != nil {
		t.Fatal(err)
	}
	pool, signals := sequencePool(t, w.dsn), &countedSignals{}
	workspaces := storage.NewPGXWorkspaceStore(pool)
	sidebar := service.NewSidebarService(workspaces, storage.NewPGXChannelStore(pool), storage.NewPGXMemberStore(pool), storage.NewPGXDMStore(pool)).
		WithReadState(storage.NewPGXConversationReadStateStore(pool)).WithExposureContexts(w.store)
	handler := httpapi.NewSidebarHandler(sidebar).
		WithExposures(httpapi.NewExposureHandler(workspaces, service.NewExposureRecorder(w.store, signals)))
	router := httpapi.NewRouter(config.Config{ServiceName: "chat-service", Env: "test"}, nil, httpapi.ReadinessState{}, validator,
		storage.NewPGXSessionValidator(pool), handler, httpapi.NewMessageHandler(nil, nil, nil), nil, nil, nil, nil, nil, nil)
	return exposureEndpoint{w, router, signals}
}

func (e exposureEndpoint) do(t *testing.T, session, method, path, body string) (int, string) {
	t.Helper()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": sequenceUser2, "sid": session, "iss": "nchat", "aud": "nchat", "jti": "j",
		"iat": time.Now().Unix(), "nbf": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix(),
	}).SignedString([]byte(endpointSecret))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	rr := httptest.NewRecorder()
	e.router.ServeHTTP(rr, req)
	return rr.Code, rr.Body.String()
}

// sidebarContext is what this session's sidebar says for the conversation.
func (e exposureEndpoint) sidebarContext(t *testing.T, session string) string {
	t.Helper()
	status, body := e.do(t, session, http.MethodGet, "/api/chat/sidebar", "")
	var answer struct {
		Data map[string]json.RawMessage `json:"data"`
	}
	if status != http.StatusOK || json.Unmarshal([]byte(body), &answer) != nil {
		t.Fatalf("sidebar = %d %s", status, body)
	}
	for _, list := range []string{"channels", "dm_conversations"} {
		var rows []struct {
			ID      string `json:"id"`
			Context string `json:"exposure_context"`
		}
		if err := json.Unmarshal(answer.Data[list], &rows); err != nil {
			t.Fatal(err)
		}
		for _, row := range rows {
			if row.ID == e.id {
				return row.Context
			}
		}
	}
	return ""
}

func (e exposureEndpoint) post(t *testing.T, session, target, accessContext string, ids ...string) (int, string) {
	t.Helper()
	segment := map[string]string{storage.ConversationReadTargetChannel: "channels", storage.ConversationReadTargetDM: "dm"}[e.kind]
	body, err := json.Marshal(map[string]any{"exposure_context": accessContext, "message_ids": ids})
	if err != nil {
		t.Fatal(err)
	}
	return e.do(t, session, http.MethodPost, "/api/chat/"+segment+"/"+target+"/exposures", string(body))
}

func (e exposureEndpoint) requirePost(t *testing.T, what string, want int, session, target, accessContext string, ids ...string) {
	t.Helper()
	before := e.fingerprint(t)
	status, body := e.post(t, session, target, accessContext, ids...)
	if status != want {
		t.Fatalf("%s: %d %s, want %d", what, status, body, want)
	}
	if want != http.StatusNoContent && e.fingerprint(t) != before {
		t.Fatalf("%s: a refused request changed the table", what)
	}
	for _, private := range append([]string{sequenceUser2, target, session, "exposure_context"}, ids...) {
		if strings.Contains(body, private) {
			t.Fatalf("%s: the answer names %s: %s", what, private, body)
		}
	}
}

func TestMessageSequencePostgreSQL_ExposureEndpointFromSidebarToBitmap(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 8)
		e := newExposureEndpoint(t, w)
		const readState = `SELECT COALESCE(md5(string_agg(r::text, '' ORDER BY r::text)), '') FROM chat.conversation_read_state r`
		var before string
		if err := w.app.QueryRow(t.Context(), readState).Scan(&before); err != nil {
			t.Fatal(err)
		}
		accessContext := e.sidebarContext(t, exposureSession)
		if accessContext == "" {
			t.Fatal("the sidebar carries no context")
		}
		e.requirePost(t, "new", http.StatusNoContent, exposureSession, w.id, accessContext, sequenceID(2), sequenceID(7))
		// A repeat, one of the reader's own and one that does not exist: the same answer.
		e.requirePost(t, "nothing new", http.StatusNoContent, exposureSession, w.id, accessContext, sequenceID(2), sequenceID(5), sequenceID(999))
		w.requireExposed(t, "after both", []int64{2, 7})
		if e.signals.n != 1 {
			t.Fatalf("%d invalidations, want one, for the new exposures", e.signals.n)
		}
		sequenceScalar(t, w.app, `SELECT bool_and((exposed_min IS NOT NULL) = $1) FROM chat.message_exposure`, true, w.id == exposureDirect)
		// Neither the cursor nor unread moved.
		sequenceScalar(t, w.app, readState, before)
		sequenceScalar(t, w.app, `SELECT count(*) FROM chat.conversation_read_state WHERE user_id = $1 AND read_seq IS NOT NULL`, int64(0), sequenceUser2)
	})
}

// A conversation of another workspace, one the reader is not in and one that does
// not exist are the same 404; a message of another conversation is ignored.
func TestMessageSequencePostgreSQL_ExposureEndpointHidesWhatIsNotTheReaders(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[2])
	w.send(t, 1, 2)
	e := newExposureEndpoint(t, w)
	accessContext := e.sidebarContext(t, exposureSession)
	sequenceExec(t, w.owner, `INSERT INTO chat.channels(id,workspace_id,slug,display_name,type) VALUES('02000000-0000-0000-0000-000000000025',$1,'closed','Closed','private')`, sequenceW)
	answers := map[string]bool{}
	for what, target := range map[string]string{
		"another workspace": sequenceC2, "a private channel": "02000000-0000-0000-0000-000000000025", "nowhere": "02000000-0000-0000-0000-0000000000ff",
	} {
		e.requirePost(t, what, http.StatusNotFound, exposureSession, target, accessContext, sequenceID(1))
		_, body := e.post(t, exposureSession, target, accessContext, sequenceID(1))
		answers[body] = true
	}
	if len(answers) != 1 {
		t.Fatalf("the refusals can be told apart: %v", answers)
	}
	// The context of one conversation, and its messages, are worth nothing in another.
	e.requirePost(t, "another conversation's context", http.StatusConflict, exposureSession, sequenceC, accessContext, sequenceID(1))
	other := e
	other.exposureTarget = exposureTargets[0]
	e.requirePost(t, "another conversation's message", http.StatusNoContent, exposureSession, sequenceC, other.sidebarContext(t, exposureSession), sequenceID(1))
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(0))
}

func TestMessageSequencePostgreSQL_ExposureEndpointRefusesWhatWasRevoked(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	e := newExposureEndpoint(t, w)
	pending := e.sidebarContext(t, exposureSession)
	e.requirePost(t, "without a context", http.StatusConflict, exposureSession, w.id, "", sequenceID(1))

	sequenceExec(t, w.owner, `UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	e.requirePost(t, "after leaving", http.StatusNotFound, exposureSession, w.id, pending, sequenceID(1))
	sequenceExec(t, w.owner, `UPDATE chat.dm_members SET status = 'active', left_at = NULL WHERE conversation_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	e.requirePost(t, "back, with what was pending", http.StatusConflict, exposureSession, w.id, pending, sequenceID(1))
	renewed := e.sidebarContext(t, exposureSession)
	e.requirePost(t, "back, shown again", http.StatusNoContent, exposureSession, w.id, renewed, sequenceID(2))

	// A policy that no longer reaches groups: no context, and no write.
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'direct' WHERE id = $1`, sequenceW)
	if got := e.sidebarContext(t, exposureSession); got != "" {
		t.Fatalf("the sidebar still carries %q", got)
	}
	e.requirePost(t, "policy narrowed", http.StatusConflict, exposureSession, w.id, renewed, sequenceID(3))
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE id = $1`, sequenceW)

	// Another session of the same reader has a context of its own.
	first := e.sidebarContext(t, exposureSession)
	sequenceExec(t, w.owner, `INSERT INTO auth.user_sessions(id,user_id) VALUES($1,$2)`, endpointSession2, sequenceUser2)
	e.requirePost(t, "another session", http.StatusConflict, endpointSession2, w.id, first, sequenceID(3))
	sequenceExec(t, w.owner, `UPDATE auth.user_sessions SET revoked_at = now() WHERE id = $1`, exposureSession)
	e.requirePost(t, "a session that ended", http.StatusUnauthorized, exposureSession, w.id, first, sequenceID(3))
	e.requirePost(t, "its replacement", http.StatusNoContent, endpointSession2, w.id, e.sidebarContext(t, endpointSession2), sequenceID(4))
	w.requireExposed(t, "in the end", []int64{2, 4})
}

func TestMessageSequencePostgreSQL_ExposureEndpointUnderConcurrency(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[4])
	w.send(t, 1, 40)
	e := newExposureEndpoint(t, w)
	accessContext := e.sidebarContext(t, exposureSession)
	statuses := make([]int, 8)
	var tabs sync.WaitGroup
	for tab := range statuses {
		tabs.Add(1)
		go func() {
			defer tabs.Done()
			statuses[tab], _ = e.post(t, exposureSession, w.id, accessContext, span(1+tab*4, 12+tab*4)...)
		}()
	}
	tabs.Wait()
	for tab, status := range statuses {
		if status != http.StatusNoContent {
			t.Fatalf("tab %d = %d", tab, status)
		}
	}
	w.requireExposed(t, "the union", foreign([2]int64{1, 40}))
}
