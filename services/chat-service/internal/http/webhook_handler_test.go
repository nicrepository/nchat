package httpapi_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	httpapi "github.com/nicrepository/nchat/services/chat-service/internal/http"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

const (
	webhookTestChannelID = "33333333-3333-4333-8333-333333333333"
	webhookTestDMID      = "44444444-4444-4444-8444-444444444444"
	webhookTestHookID    = "55555555-5555-4555-8555-555555555555"
)

type fakeWebhookManager struct {
	listOut   service.ListWebhooksOutput
	createOut service.CreateWebhookOutput
	viewOut   service.WebhookView
	testOut   service.ManualWebhookTestResult
	err       error
	lastScope service.WebhookConversationScope
	lastID    string
	lastAuth  bool
}

func (f *fakeWebhookManager) ListWebhooks(_ context.Context, s service.WebhookConversationScope) (service.ListWebhooksOutput, error) {
	f.lastScope = s
	return f.listOut, f.err
}
func (f *fakeWebhookManager) CreateWebhook(_ context.Context, in service.CreateWebhookInput) (service.CreateWebhookOutput, error) {
	f.lastScope = in.Scope
	return f.createOut, f.err
}
func (f *fakeWebhookManager) UpdateWebhook(_ context.Context, in service.UpdateWebhookInput) (service.WebhookView, error) {
	f.lastScope, f.lastID = in.Scope, in.WebhookID
	return f.viewOut, f.err
}
func (f *fakeWebhookManager) RotateSecret(_ context.Context, s service.WebhookConversationScope, id string) (service.CreateWebhookOutput, error) {
	f.lastScope, f.lastID = s, id
	return f.createOut, f.err
}
func (f *fakeWebhookManager) DecideConsent(_ context.Context, s service.WebhookConversationScope, id string, approve bool) (service.WebhookView, error) {
	f.lastScope, f.lastID, f.lastAuth = s, id, approve
	return f.viewOut, f.err
}
func (f *fakeWebhookManager) DeleteWebhook(_ context.Context, s service.WebhookConversationScope, id string) error {
	f.lastScope, f.lastID = s, id
	return f.err
}
func (f *fakeWebhookManager) TestOutgoingWebhook(_ context.Context, s service.WebhookConversationScope, id string) (service.ManualWebhookTestResult, error) {
	f.lastScope, f.lastID = s, id
	return f.testOut, f.err
}

type fakeIncomingDeliverer struct {
	lastInput service.IncomingWebhookInput
	out       service.IncomingWebhookOutput
	err       error
}

func (f *fakeIncomingDeliverer) Deliver(_ context.Context, in service.IncomingWebhookInput) (service.IncomingWebhookOutput, error) {
	f.lastInput = in
	return f.out, f.err
}

type keyedWebhookLimiter struct {
	counts map[string]int
	limits map[string]int
}

func (l *keyedWebhookLimiter) AllowActionWithLimit(_ context.Context, key, action string, maxActions, _ int) (bool, error) {
	if l.counts == nil {
		l.counts = map[string]int{}
	}
	k := action + ":" + key
	l.counts[k]++
	if custom, ok := l.limits[action]; ok {
		return l.counts[k] <= custom, nil
	}
	return l.counts[k] <= maxActions, nil
}

func newWebhookRouteEnv(t *testing.T, mgr *fakeWebhookManager, inc *fakeIncomingDeliverer, limiter *keyedWebhookLimiter) (http.Handler, string) {
	t.Helper()
	ws := &fakeWorkspaceResolver{workspace: activeWorkspace()}
	wh := httpapi.NewWebhookHandler(ws, mgr, inc, limiter, nil)
	msgHandler := httpapi.NewMessageHandler(ws, nil, nil).WithWebhooks(wh)
	router := httpapi.NewRouter(
		sidebarTestConfig(), nil, httpapi.ReadinessState{},
		makeTestValidator(t), allowAllSessionValidator{},
		httpapi.NewSidebarHandler(nil), msgHandler, nil, nil, nil, nil, nil, nil,
	)
	auth := bearer(makeTestToken(t, testUserID, testHMACSecret, testIssuer, testAudience, time.Hour))
	return router, auth
}

func sampleWebhookView() service.WebhookView {
	now := time.Unix(1_800_000_000, 0).UTC()
	return service.WebhookView{
		Webhook: domain.ConversationWebhook{
			ID: webhookTestHookID, Direction: domain.WebhookDirectionIncoming,
			Name: "GitHub", CredentialHint: service.WebhookSecretPrefix + "abcd…", Enabled: true,
			ConsentStatus: domain.WebhookConsentNotRequired, Health: domain.WebhookHealthActive,
			CreatedBy: testUserID, CreatedAt: now, UpdatedAt: now,
		},
		CanEdit: true, CanDelete: true,
	}
}

func TestWebhookRoutes_ManagementAuthAndLifecycle(t *testing.T) {
	view := sampleWebhookView()
	testCred := service.WebhookSecretPrefix + "fixture"
	mgr := &fakeWebhookManager{
		listOut:   service.ListWebhooksOutput{CanManage: true, ActiveCount: 1, Webhooks: []service.WebhookView{view}},
		createOut: service.CreateWebhookOutput{Webhook: view, Secret: testCred},
		viewOut:   view,
		testOut:   service.ManualWebhookTestResult{Success: true, StatusCode: 202, LatencyMs: 14},
	}
	router, auth := newWebhookRouteEnv(t, mgr, &fakeIncomingDeliverer{}, &keyedWebhookLimiter{})

	// Unauthenticated management call is rejected.
	req := httptest.NewRequest(http.MethodGet, "/api/chat/channels/"+webhookTestChannelID+"/webhooks", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated list got %d, want 401", rec.Code)
	}

	// Authenticated list & create on channel.
	req = httptest.NewRequest(http.MethodGet, "/api/chat/channels/"+webhookTestChannelID+"/webhooks", nil)
	req.Header.Set("Authorization", auth)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("list got %d cache=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}

	req = httptest.NewRequest(http.MethodPost, "/api/chat/channels/"+webhookTestChannelID+"/webhooks",
		strings.NewReader(`{"direction":"incoming","name":"GitHub"}`))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create got %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Data struct {
			Secret      string `json:"secret"`
			IncomingURL string `json:"incoming_url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Data.Secret != testCred || created.Data.IncomingURL != "/api/chat/integrations/webhooks/incoming/"+webhookTestHookID {
		t.Fatalf("unexpected create response: %+v", created)
	}

	// DM consent endpoint.
	req = httptest.NewRequest(http.MethodPost, "/api/chat/dm/"+webhookTestDMID+"/webhooks/"+webhookTestHookID+"/consent",
		strings.NewReader(`{"approved":true}`))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !mgr.lastAuth || mgr.lastScope.DMConversationID != webhookTestDMID {
		t.Fatalf("consent got %d scope=%+v", rec.Code, mgr.lastScope)
	}

	// Rotate, test, patch, delete.
	for _, tc := range []struct {
		method, path, body string
		want               int
	}{
		{http.MethodPost, "/api/chat/channels/" + webhookTestChannelID + "/webhooks/" + webhookTestHookID + "/rotate-secret", "", http.StatusOK},
		{http.MethodPost, "/api/chat/channels/" + webhookTestChannelID + "/webhooks/" + webhookTestHookID + "/test", "", http.StatusOK},
		{http.MethodPatch, "/api/chat/channels/" + webhookTestChannelID + "/webhooks/" + webhookTestHookID, `{"enabled":false}`, http.StatusOK},
		{http.MethodDelete, "/api/chat/channels/" + webhookTestChannelID + "/webhooks/" + webhookTestHookID, "", http.StatusNoContent},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Authorization", auth)
		if tc.body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%s %s got %d, want %d (%s)", tc.method, tc.path, w.Code, tc.want, w.Body.String())
		}
	}

	// Encryption unconfigured -> 503.
	mgr.err = service.ErrWebhookEncryptionUnavailable
	r := httptest.NewRequest(http.MethodPost, "/api/chat/channels/"+webhookTestChannelID+"/webhooks",
		strings.NewReader(`{"direction":"outgoing","name":"Ops","target_url":"https://hooks.example.com/a","events":["message.created"]}`))
	r.Header.Set("Authorization", auth)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("missing key got %d, want 503", w.Code)
	}
}

func TestWebhookRoutes_IncomingSecurityIdempotencyAndRateLimits(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	inc := &fakeIncomingDeliverer{
		out: service.IncomingWebhookOutput{
			Message: domain.Message{
				ID: "msg-1", WorkspaceID: testWorkspaceID, ChannelID: webhookTestChannelID,
				SenderID: webhookTestHookID, SenderDisplayName: "CI", IsIntegration: true,
				Kind: domain.MessageKindUser, BodyText: "ok", BodyFormat: domain.MessageBodyFormatV1,
				Status: domain.MessageStatusActive, CreatedAt: now, UpdatedAt: now,
			},
		},
	}
	limiter := &keyedWebhookLimiter{}
	router, _ := newWebhookRouteEnv(t, &fakeWebhookManager{}, inc, limiter)
	path := "/api/chat/integrations/webhooks/incoming/" + webhookTestHookID

	// Missing secret -> 401.
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"hi"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing secret got %d, want 401", rec.Code)
	}

	// Impersonation attempt / unknown field -> 400.
	for _, body := range []string{
		`{"text":"hi","user_id":"00000000-0000-0000-0000-000000000001"}`,
		`{"text":"hi","sender_id":"abc"}`,
		`{"text":"hi","username":"admin"}`,
		`{"text":"hi","role":"owner"}`,
		`{"text":"hi","avatar_url":"https://evil.example/x.png"}`,
	} {
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer nchat_whk_123")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			t.Errorf("impersonation payload %s got %d, want 400", body, w.Code)
		}
	}

	// Conflicting Idempotency-Key and external_id -> 400.
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"hi","external_id":"a"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
	req.Header.Set("Idempotency-Key", "b")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("conflicting idempotency got %d, want 400", rec.Code)
	}

	// Valid delivery -> 201 with is_integration=true.
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"deploy ok","external_id":"dep-1"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"is_integration":true`) {
		t.Fatalf("valid delivery got %d: %s", rec.Code, rec.Body.String())
	}

	// Replayed delivery -> 200 with Idempotency-Replayed header.
	inc.out.Replayed = true
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"deploy ok","external_id":"dep-1"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Idempotency-Replayed") != "true" {
		t.Fatalf("replay got %d header=%q", rec.Code, rec.Header().Get("Idempotency-Replayed"))
	}

	// Inactive webhook -> 403; wrong secret -> 401; workspace rate limit -> 429.
	for _, tc := range []struct {
		err  error
		want int
	}{
		{service.ErrWebhookUnauthorized, http.StatusUnauthorized},
		{service.ErrWebhookInactive, http.StatusForbidden},
		{service.ErrWebhookRateLimited, http.StatusTooManyRequests},
		{errors.New("boom"), http.StatusInternalServerError},
	} {
		inc.err = tc.err
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"x"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("err %v got %d, want %d", tc.err, w.Code, tc.want)
		}
	}

	// Per-webhook rate limit enforced before service call.
	limiter.limits = map[string]int{"webhook_incoming_hook": 0}
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "60" {
		t.Fatalf("rate limit got %d retry-after=%q", rec.Code, rec.Header().Get("Retry-After"))
	}
}
