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
		strings.NewReader(`{"direction":"incoming","name":"GitHub","allow_mass_mentions":true}`))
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

	// Valid delivery -> 201 with is_integration=true and redacted body_text/webhook_mentions (anti-enumeration).
	inc.out.Message.BodyText = "Oi @[Alice Real](mention:user:11111111-1111-4111-8111-111111111111)"
	inc.out.Message.WebhookMentions = []domain.WebhookMention{{Type: "user", ID: "11111111-1111-4111-8111-111111111111", Label: "Alice Real"}}
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"deploy ok","external_id":"dep-1"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"is_integration":true`) {
		t.Fatalf("valid delivery got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "webhook_mentions") ||
		strings.Contains(rec.Body.String(), "body_text") ||
		strings.Contains(rec.Body.String(), "Alice Real") {
		t.Fatalf("incoming response must redact body_text and webhook_mentions to prevent enumeration: %s", rec.Body.String())
	}
	inc.out.Message.BodyText = "ok"
	inc.out.Message.WebhookMentions = nil

	// Rich card payload forwards schema_version and attachments and serializes webhook_attachments.
	inc.out.Message.WebhookAttachments = []domain.WebhookAttachment{{Type: "card", Title: "Build", Severity: "success"}}
	inc.out.Message.BodyFormat = domain.MessageBodyFormatV2
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"schema_version":"1","attachments":[{"type":"card","title":"Build","severity":"success"}]}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"webhook_attachments":[{"type":"card","title":"Build","severity":"success"}]`) {
		t.Fatalf("rich delivery got %d: %s", rec.Code, rec.Body.String())
	}

	// Deleted message redacts webhook_attachments and webhook_mentions in mapToMessageJSON.
	deletedJSON := httpapi.ExportMapToMessageJSON(domain.Message{
		ID: "msg-del", SenderID: webhookTestHookID, IsIntegration: true,
		Status:             domain.MessageStatusDeleted,
		WebhookAttachments: []domain.WebhookAttachment{{Type: "card", Title: "Secret", Severity: "info"}},
		WebhookMentions:    []domain.WebhookMention{{Type: "user", ID: "11111111-1111-4111-8111-111111111111", Label: "Alice"}},
	})
	if !deletedJSON.IsRemoved || len(deletedJSON.WebhookAttachments) != 0 || len(deletedJSON.WebhookMentions) != 0 {
		t.Fatalf("deleted message must redact webhook_attachments and webhook_mentions: %+v %+v", deletedJSON.WebhookAttachments, deletedJSON.WebhookMentions)
	}

	// Active message serializes body_text and webhook_mentions for authenticated history.
	activeJSON := httpapi.ExportMapToMessageJSON(domain.Message{
		ID: "msg-act", SenderID: webhookTestHookID, IsIntegration: true,
		Status:          domain.MessageStatusActive,
		BodyText:        "Oi @[Alice](mention:user:11111111-1111-4111-8111-111111111111)",
		WebhookMentions: []domain.WebhookMention{{Type: "user", ID: "11111111-1111-4111-8111-111111111111", Label: "Alice"}},
	})
	if len(activeJSON.WebhookMentions) != 1 || activeJSON.WebhookMentions[0].Label != "Alice" || activeJSON.BodyText == "" {
		t.Fatalf("active message must carry body_text and webhook_mentions: %+v", activeJSON)
	}

	// Replayed delivery -> 200 with Idempotency-Replayed header and redacted mentions/body_text.
	inc.out.Replayed = true
	inc.out.Message.BodyText = "Oi @[Alice Real](mention:user:11111111-1111-4111-8111-111111111111)"
	inc.out.Message.WebhookMentions = []domain.WebhookMention{{Type: "user", ID: "11111111-1111-4111-8111-111111111111", Label: "Alice Real"}}
	req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"text":"deploy ok","external_id":"dep-1"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Idempotency-Replayed") != "true" {
		t.Fatalf("replay got %d header=%q", rec.Code, rec.Header().Get("Idempotency-Replayed"))
	}
	if strings.Contains(rec.Body.String(), "webhook_mentions") ||
		strings.Contains(rec.Body.String(), "body_text") ||
		strings.Contains(rec.Body.String(), "Alice Real") {
		t.Fatalf("replayed incoming response must redact body_text and webhook_mentions: %s", rec.Body.String())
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

func TestWebhookRoutes_DMAndErrorMappings(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	view := sampleWebhookView()
	view.Webhook.LastDeliveryAt = now
	view.Webhook.LastDeliveryStatus = 200
	view.Webhook.LastDeliveryError = "none"
	view.Webhook.NextRetryAt = now.Add(time.Minute)

	mgr := &fakeWebhookManager{
		listOut:   service.ListWebhooksOutput{CanManage: true, IsDM: true, Webhooks: []service.WebhookView{view}},
		createOut: service.CreateWebhookOutput{Webhook: view, Secret: service.WebhookSecretPrefix + "dmsec"},
		viewOut:   view,
		testOut:   service.ManualWebhookTestResult{Success: true, StatusCode: 204, LatencyMs: 12},
	}
	limiter := &keyedWebhookLimiter{}
	router, auth := newWebhookRouteEnv(t, mgr, &fakeIncomingDeliverer{}, limiter)
	dmBase := "/api/chat/dm/" + webhookTestDMID + "/webhooks"

	for _, tc := range []struct {
		method string
		path   string
		body   string
		want   int
	}{
		{http.MethodGet, dmBase, "", http.StatusOK},
		{http.MethodPost, dmBase, `{"direction":"incoming","name":"DM Hook"}`, http.StatusCreated},
		{http.MethodPatch, dmBase + "/" + webhookTestHookID, `{"name":"Renamed","enabled":true}`, http.StatusOK},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/rotate-secret", "", http.StatusOK},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/test", "", http.StatusOK},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/consent", `{"approved":false}`, http.StatusOK},
		{http.MethodDelete, dmBase + "/" + webhookTestHookID, "", http.StatusNoContent},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", auth)
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Fatalf("%s %s got %d, want %d (%s)", tc.method, tc.path, w.Code, tc.want, w.Body.String())
		}
	}

	// Missing approved field in DecideDMConsent -> 400.
	req := httptest.NewRequest(http.MethodPost, dmBase+"/"+webhookTestHookID+"/consent", strings.NewReader(`{}`))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing approved got %d, want 400", rec.Code)
	}

	// writeWebhookError status mappings across error types.
	for _, tc := range []struct {
		err  error
		want int
	}{
		{domain.ErrNotFound, http.StatusNotFound},
		{domain.ErrForbidden, http.StatusForbidden},
		{domain.ErrConflict, http.StatusConflict},
		{domain.ErrInvalidInput, http.StatusBadRequest},
		{service.ErrWebhookEncryptionUnavailable, http.StatusServiceUnavailable},
		{errors.New("unexpected"), http.StatusInternalServerError},
	} {
		mgr.err = tc.err
		r := httptest.NewRequest(http.MethodGet, dmBase, nil)
		r.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("mgr err %v got %d, want %d", tc.err, w.Code, tc.want)
		}
	}
	mgr.err = nil

	// Manage rate limit -> 429.
	limiter.limits = map[string]int{"webhook_list": 0}
	req = httptest.NewRequest(http.MethodGet, dmBase, nil)
	req.Header.Set("Authorization", auth)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("manage rate limit got %d, want 429", rec.Code)
	}
	limiter.limits = nil

	// Validation & error branches across update/delete/rotate/test/incoming.
	for _, tc := range []struct {
		method string
		path   string
		ct     string
		body   string
		want   int
	}{
		{http.MethodPatch, dmBase + "/not-a-uuid", "application/json", `{}`, http.StatusBadRequest},
		{http.MethodPatch, dmBase + "/" + webhookTestHookID, "text/plain", `{}`, http.StatusUnsupportedMediaType},
		{http.MethodPatch, dmBase + "/" + webhookTestHookID, "application/json", `{"bad_field":1}`, http.StatusBadRequest},
		{http.MethodDelete, dmBase + "/not-a-uuid", "", "", http.StatusBadRequest},
		{http.MethodPost, dmBase + "/not-a-uuid/rotate-secret", "", "", http.StatusBadRequest},
		{http.MethodPost, dmBase + "/not-a-uuid/test", "", "", http.StatusBadRequest},
		{http.MethodPost, dmBase + "/not-a-uuid/consent", "application/json", `{"approved":true}`, http.StatusBadRequest},
		{http.MethodPost, "/api/chat/integrations/webhooks/incoming/not-a-uuid", "application/json", `{"text":"hi"}`, http.StatusBadRequest},
		{http.MethodPost, "/api/chat/integrations/webhooks/incoming/" + webhookTestHookID, "text/plain", `{"text":"hi"}`, http.StatusUnsupportedMediaType},
		{http.MethodPost, "/api/chat/integrations/webhooks/incoming/" + webhookTestHookID, "application/json", `{"text":"hi"}{"extra":1}`, http.StatusBadRequest},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Authorization", auth)
		if tc.ct != "" {
			r.Header.Set("Content-Type", tc.ct)
		}
		if strings.Contains(tc.path, "/incoming/") {
			r.Header.Set("X-NChat-Webhook-Secret", "nchat_whk_123")
			r.RemoteAddr = "198.51.100.10"
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%s %s got %d, want %d (%s)", tc.method, tc.path, w.Code, tc.want, w.Body.String())
		}
	}

	// Handler errors propagated from Update/Delete/Rotate/Test/Consent.
	mgr.err = domain.ErrNotFound
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPatch, dmBase + "/" + webhookTestHookID, `{"name":"x"}`},
		{http.MethodDelete, dmBase + "/" + webhookTestHookID, ""},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/rotate-secret", ""},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/test", ""},
		{http.MethodPost, dmBase + "/" + webhookTestHookID + "/consent", `{"approved":true}`},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Authorization", auth)
		if tc.body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s %s err propagation got %d, want 404", tc.method, tc.path, w.Code)
		}
	}
}
