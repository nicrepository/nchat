package httpapi_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	httpapi "github.com/nicrepository/nchat/services/chat-service/internal/http"
)

// Issue #1364, E3: POST …/exposures. What the statement decides is covered with
// PostgreSQL, in storage; this is the contract in front of it.

const (
	exposureChannelPath = "/api/chat/channels/" + readRateChannel + "/exposures"
	exposureDMPath      = "/api/chat/dm/" + readRateDM + "/exposures"
	exposureContext     = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

type recordingExposures struct {
	args     []string
	ids      []string
	calls    int
	recorded bool
	err      error
}

func (s *recordingExposures) Record(_ context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, messageIDs []string) (bool, error) {
	s.calls++
	s.args = []string{workspaceID, userID, sessionID, targetType, targetID, accessContext}
	s.ids = messageIDs
	return s.recorded, s.err
}

type exposureWorkspaces struct{ err error }

func (s exposureWorkspaces) GetDefaultWorkspace(context.Context) (domain.Workspace, error) {
	return domain.Workspace{ID: "ws-1"}, s.err
}

type exposureEnv struct {
	t       *testing.T
	router  http.Handler
	records *recordingExposures
	metrics *observability.Metrics
}

func newExposureEnv(t *testing.T, records *recordingExposures, workspaces exposureWorkspaces) *exposureEnv {
	t.Helper()
	metrics := observability.NewMetrics(observability.Config{ServiceName: "chat-service", Environment: "test", MetricsEnabled: true})
	sidebar := httpapi.NewSidebarHandler(&readingAndPinningProvider{})
	if records != nil {
		sidebar.WithExposures(httpapi.NewExposureHandler(workspaces, records))
	}
	router := httpapi.NewRouter(sidebarTestConfig(), nil, httpapi.ReadinessState{}, makeTestValidator(t), allowAllSessionValidator{},
		sidebar, httpapi.NewMessageHandler(nil, nil, nil), nil, nil, nil, nil, nil, nil, metrics)
	return &exposureEnv{t: t, router: router, records: records, metrics: metrics}
}

func (e *exposureEnv) send(path, user string, body io.Reader) *httptest.ResponseRecorder {
	e.t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, body)
	if user != "" {
		setBearerToken(req, makeTestToken(e.t, user, testHMACSecret, testIssuer, testAudience, time.Hour))
	}
	rr := httptest.NewRecorder()
	e.router.ServeHTTP(rr, req)
	return rr
}

func (e *exposureEnv) scrape() string {
	rr := httptest.NewRecorder()
	e.metrics.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	return rr.Body.String()
}

func exposureIDs(n int) []string {
	ids := make([]string, n)
	for i := range ids {
		ids[i] = fmt.Sprintf("33333333-3333-4333-8333-%012d", i)
	}
	return ids
}

func exposureBody(ids ...string) string {
	return `{"exposure_context":"` + exposureContext + `","message_ids":["` + strings.Join(ids, `","`) + `"]}`
}

func TestExposures_RecordWhatTheSessionNamesAndSayNothingBack(t *testing.T) {
	for _, tc := range []struct{ path, kind, target string }{
		{exposureChannelPath, "channel", readRateChannel},
		{exposureDMPath, "dm", readRateDM},
	} {
		// New, duplicate or not eligible: the answer is the same, to the byte.
		for _, recorded := range []bool{true, false} {
			env := newExposureEnv(t, &recordingExposures{recorded: recorded}, exposureWorkspaces{})
			ids := exposureIDs(2)
			rr := env.send(tc.path, testUserID, strings.NewReader(exposureBody(ids...)))
			if rr.Code != http.StatusNoContent || rr.Body.Len() != 0 {
				t.Fatalf("%s: %d %q", tc.path, rr.Code, rr.Body)
			}
			want := []string{"ws-1", testUserID, testSessionID, tc.kind, tc.target, exposureContext}
			if !reflect.DeepEqual(env.records.args, want) || !reflect.DeepEqual(env.records.ids, ids) {
				t.Fatalf("args = %v %v, want %v %v", env.records.args, env.records.ids, want, ids)
			}
		}
	}
}

// The capability closed is a server without the route: nothing is decoded,
// counted against a budget or told apart from any other unknown path.
func TestExposures_AnswerNotFoundWithoutTheCapability(t *testing.T) {
	env := newExposureEnv(t, nil, exposureWorkspaces{})
	unknown := env.send("/api/chat/nothing-here", testUserID, nil)
	for _, path := range []string{exposureChannelPath, exposureDMPath} {
		for range 70 {
			rr := env.send(path, testUserID, strings.NewReader(`{`))
			if rr.Code != http.StatusNotFound || rr.Body.String() != unknown.Body.String() {
				t.Fatalf("%s: %d %s, want %s", path, rr.Code, rr.Body, unknown.Body)
			}
		}
	}
	if strings.Contains(env.scrape(), "chat_message_exposure") {
		t.Fatal("a closed capability publishes exposure metrics")
	}
}

func TestExposures_RefuseTheWholeBatchBeforeRecording(t *testing.T) {
	id := exposureIDs(1)[0]
	for name, body := range map[string]string{
		"empty body":          ``,
		"not json":            `{`,
		"not an object":       `["` + id + `"]`,
		"null":                `null`,
		"no ids":              `{"exposure_context":"` + exposureContext + `"}`,
		"empty ids":           `{"exposure_context":"` + exposureContext + `","message_ids":[]}`,
		"null ids":            `{"exposure_context":"` + exposureContext + `","message_ids":null}`,
		"ids not a list":      `{"exposure_context":"` + exposureContext + `","message_ids":"` + id + `"}`,
		"a numeric id":        `{"exposure_context":"` + exposureContext + `","message_ids":[1]}`,
		"a null id":           `{"exposure_context":"` + exposureContext + `","message_ids":["` + id + `",null]}`,
		"an invalid id":       exposureBody(id, "m-1"),
		"the nil uuid":        exposureBody(id, "00000000-0000-0000-0000-000000000000"),
		"101 ids":             exposureBody(exposureIDs(101)...),
		"a numeric context":   `{"exposure_context":1,"message_ids":["` + id + `"]}`,
		"a null context":      `{"exposure_context":null,"message_ids":["` + id + `"]}`,
		"a NUL in context":    `{"exposure_context":"a\u0000","message_ids":["` + id + `"]}`,
		"an unknown field":    `{"exposure_context":"` + exposureContext + `","message_ids":["` + id + `"],"user_id":"x"}`,
		"a sequence":          `{"exposure_context":"` + exposureContext + `","message_ids":["` + id + `"],"message_seq":1}`,
		"another case":        `{"Exposure_Context":"` + exposureContext + `","message_ids":["` + id + `"]}`,
		"a repeated field":    `{"exposure_context":"` + exposureContext + `","message_ids":["` + id + `"],"message_ids":["` + id + `"]}`,
		"content after it":    exposureBody(id) + `{}`,
		"over 8 KiB":          exposureBody(id) + strings.Repeat(" ", 8<<10),
		"over 8 KiB, invalid": `{"exposure_context":"` + strings.Repeat("a", 8<<10) + `","message_ids":["` + id + `"]}`,
	} {
		t.Run(name, func(t *testing.T) {
			env := newExposureEnv(t, &recordingExposures{}, exposureWorkspaces{})
			// Both with a known length and without one (chunked), as SEC-02 needs.
			for _, reader := range []io.Reader{strings.NewReader(body), io.MultiReader(strings.NewReader(body))} {
				rr := env.send(exposureDMPath, testUserID, reader)
				if rr.Code != http.StatusBadRequest || strings.Contains(rr.Body.String(), id) {
					t.Fatalf("%d %s, want 400 naming no id", rr.Code, rr.Body)
				}
			}
			if env.records.calls != 0 {
				t.Fatal("an invalid batch reached the recorder")
			}
		})
	}

	env := newExposureEnv(t, &recordingExposures{}, exposureWorkspaces{})
	if rr := env.send("/api/chat/dm/not-a-uuid/exposures", testUserID, strings.NewReader(exposureBody(id))); rr.Code != http.StatusBadRequest || env.records.calls != 0 {
		t.Fatalf("invalid conversation: %d", rr.Code)
	}
}

// T-9: a full batch fits in the body limit with room to spare, and is accepted
// without a declared length too.
func TestExposures_AcceptAFullBatch(t *testing.T) {
	body := exposureBody(exposureIDs(100)...)
	if len(body) > 4<<10 {
		t.Fatalf("a full batch is %d bytes, over half of the limit", len(body))
	}
	env := newExposureEnv(t, &recordingExposures{}, exposureWorkspaces{})
	for _, reader := range []io.Reader{strings.NewReader(body), io.MultiReader(strings.NewReader(body))} {
		if rr := env.send(exposureChannelPath, testUserID, reader); rr.Code != http.StatusNoContent || len(env.records.ids) != 100 {
			t.Fatalf("%d with %d ids", rr.Code, len(env.records.ids))
		}
	}
}

func TestExposures_MapWhatTheRecorderAnswers(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		workspaces exposureWorkspaces
		want       int
	}{
		{"no access or no conversation", domain.ErrNotFound, exposureWorkspaces{}, http.StatusNotFound},
		{"stale context or policy", domain.ErrExposureContextStale, exposureWorkspaces{}, http.StatusConflict},
		{"write failed", errors.New("secret " + exposureContext), exposureWorkspaces{}, http.StatusInternalServerError},
		{"no workspace", nil, exposureWorkspaces{domain.ErrNotFound}, http.StatusNotFound},
		{"workspace lookup failed", nil, exposureWorkspaces{errors.New("secret")}, http.StatusInternalServerError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newExposureEnv(t, &recordingExposures{err: tc.err}, tc.workspaces)
			id := exposureIDs(1)[0]
			rr := env.send(exposureDMPath, testUserID, strings.NewReader(exposureBody(id)))
			body := rr.Body.String()
			if rr.Code != tc.want || strings.Contains(body, "secret") || strings.Contains(body, exposureContext) || strings.Contains(body, id) || strings.Contains(body, readRateDM) {
				t.Fatalf("%d %s, want %d", rr.Code, body, tc.want)
			}
		})
	}

	// An absent context is a client without one, for the statement to refuse:
	// 404 or 409 depends on access, which only it knows.
	env := newExposureEnv(t, &recordingExposures{err: domain.ErrExposureContextStale}, exposureWorkspaces{})
	rr := env.send(exposureDMPath, testUserID, strings.NewReader(`{"message_ids":["`+exposureIDs(1)[0]+`"]}`))
	if rr.Code != http.StatusConflict || env.records.args[5] != "" {
		t.Fatalf("without a context: %d, args %v", rr.Code, env.records.args)
	}
}

func TestExposures_RequireAuthentication(t *testing.T) {
	env := newExposureEnv(t, &recordingExposures{}, exposureWorkspaces{})
	for _, path := range []string{exposureChannelPath, exposureDMPath} {
		if rr := env.send(path, "", strings.NewReader(exposureBody(exposureIDs(1)...))); rr.Code != http.StatusUnauthorized {
			t.Fatalf("anonymous %s = %d, want 401", path, rr.Code)
		}
	}
	if env.records.calls != 0 {
		t.Fatal("an anonymous request reached the recorder")
	}
}

// T-9: sixty a minute, for both kinds together. The client sends one request
// every two seconds per conversation, so a reader in one spends half of it.
func TestExposures_HaveABudgetOfTheirOwn(t *testing.T) {
	env := newExposureEnv(t, &recordingExposures{}, exposureWorkspaces{})
	send := func(path, user string) *httptest.ResponseRecorder {
		return env.send(path, user, strings.NewReader(exposureBody(exposureIDs(1)...)))
	}
	for i := range 60 {
		path := exposureChannelPath
		if i%2 == 1 {
			path = exposureDMPath
		}
		if rr := send(path, testUserID); rr.Code != http.StatusNoContent {
			t.Fatalf("request %d = %d", i+1, rr.Code)
		}
	}
	if rr := send(exposureDMPath, testUserID); rr.Code != http.StatusTooManyRequests || rr.Header().Get("Retry-After") != "60" {
		t.Fatalf("request 61 = %d (Retry-After %q)", rr.Code, rr.Header().Get("Retry-After"))
	}
	if env.records.calls != 60 {
		t.Fatalf("the recorder saw %d requests", env.records.calls)
	}
	if rr := env.send("/api/chat/dm/"+readRateDM+"/read", testUserID, nil); rr.Code != http.StatusOK {
		t.Fatalf("a read after the exposure budget = %d", rr.Code)
	}
	if rr := send(exposureDMPath, "another-user-456"); rr.Code != http.StatusNoContent {
		t.Fatalf("another reader = %d", rr.Code)
	}
}

func TestExposures_MetricsCountResultsAndNameNobody(t *testing.T) {
	records := &recordingExposures{recorded: true}
	env := newExposureEnv(t, records, exposureWorkspaces{})
	send := func() { env.send(exposureDMPath, testUserID, strings.NewReader(exposureBody(exposureIDs(1)...))) }
	send()
	records.recorded = false
	send()
	records.err = domain.ErrNotFound
	send()
	records.err = domain.ErrExposureContextStale
	send()
	records.err = errors.New("down")
	send()
	env.send(exposureDMPath, testUserID, strings.NewReader(`{`))
	for range 54 {
		send()
	}
	send() // The sixty-first.

	body := env.scrape()
	for _, want := range []string{
		`chat_message_exposure_requests_total{result="recorded"} 1`,
		`chat_message_exposure_requests_total{result="unchanged"} 1`,
		`chat_message_exposure_requests_total{result="denied"} 1`,
		`chat_message_exposure_requests_total{result="stale"} 1`,
		`chat_message_exposure_requests_total{result="invalid"} 1`,
		`chat_message_exposure_requests_total{result="error"} 55`,
		`chat_message_exposure_requests_total{result="rate_limited"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %s", want)
		}
	}
	for _, private := range []string{testUserID, readRateDM, exposureContext, exposureIDs(1)[0], testSessionID} {
		if strings.Contains(body, private) {
			t.Errorf("metrics carry %q", private)
		}
	}
}
