package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

const (
	webhookManageRateLimit       = 30
	webhookRateWindowSeconds     = 60
	webhookIncomingIPRateLimit   = 120
	webhookIncomingHookRateLimit = 60
	maxIncomingWebhookBodyBytes  = 64 << 10
)

type webhookManager interface {
	ListWebhooks(context.Context, service.WebhookConversationScope) (service.ListWebhooksOutput, error)
	CreateWebhook(context.Context, service.CreateWebhookInput) (service.CreateWebhookOutput, error)
	UpdateWebhook(context.Context, service.UpdateWebhookInput) (service.WebhookView, error)
	RotateSecret(context.Context, service.WebhookConversationScope, string) (service.CreateWebhookOutput, error)
	DecideConsent(context.Context, service.WebhookConversationScope, string, bool) (service.WebhookView, error)
	DeleteWebhook(context.Context, service.WebhookConversationScope, string) error
	TestOutgoingWebhook(context.Context, service.WebhookConversationScope, string) (service.ManualWebhookTestResult, error)
}

type webhookIncomingDeliverer interface {
	Deliver(context.Context, service.IncomingWebhookInput) (service.IncomingWebhookOutput, error)
}

// WebhookHandler serves conversation webhook administration and incoming
// webhook deliveries (issue #499).
type WebhookHandler struct {
	workspaces workspaceResolver
	manager    webhookManager
	incoming   webhookIncomingDeliverer
	limiter    actionRateLimiter
	metrics    service.WebhookMetricsObserver
}

// NewWebhookHandler builds a WebhookHandler.
func NewWebhookHandler(
	workspaces workspaceResolver,
	manager webhookManager,
	incoming webhookIncomingDeliverer,
	limiter actionRateLimiter,
	metrics service.WebhookMetricsObserver,
) *WebhookHandler {
	return &WebhookHandler{
		workspaces: workspaces,
		manager:    manager,
		incoming:   incoming,
		limiter:    limiter,
		metrics:    metrics,
	}
}

type webhookViewJSON struct {
	ID                  string   `json:"id"`
	Direction           string   `json:"direction"`
	Name                string   `json:"name"`
	AvatarURL           string   `json:"avatar_url,omitempty"`
	TargetURL           string   `json:"target_url,omitempty"`
	Events              []string `json:"events"`
	CredentialHint      string   `json:"credential_hint"`
	Enabled             bool     `json:"enabled"`
	AllowMassMentions   bool     `json:"allow_mass_mentions"`
	ConsentStatus       string   `json:"consent_status"`
	ConsentedBy         string   `json:"consented_by,omitempty"`
	Health              string   `json:"health"`
	ConsecutiveFailures int      `json:"consecutive_failures"`
	LastDeliveryAt      *string  `json:"last_delivery_at,omitempty"`
	LastDeliveryStatus  *int     `json:"last_delivery_status,omitempty"`
	LastDeliveryError   string   `json:"last_delivery_error,omitempty"`
	NextRetryAt         *string  `json:"next_retry_at,omitempty"`
	CreatedBy           string   `json:"created_by"`
	CreatedAt           string   `json:"created_at"`
	UpdatedAt           string   `json:"updated_at"`
	CanEdit             bool     `json:"can_edit"`
	CanDelete           bool     `json:"can_delete"`
	CanDecideConsent    bool     `json:"can_decide_consent"`
}

type listWebhooksResponse struct {
	CanManage           bool              `json:"can_manage"`
	IsDM                bool              `json:"is_dm"`
	ActiveCount         int               `json:"active_count"`
	PendingConsentCount int               `json:"pending_consent_count"`
	Webhooks            []webhookViewJSON `json:"webhooks"`
}

type createWebhookResponse struct {
	Webhook     webhookViewJSON `json:"webhook"`
	Secret      string          `json:"secret"`
	IncomingURL string          `json:"incoming_url,omitempty"`
}

type createWebhookRequest struct {
	Direction         string   `json:"direction"`
	Name              string   `json:"name"`
	AvatarURL         string   `json:"avatar_url"`
	TargetURL         string   `json:"target_url"`
	Events            []string `json:"events"`
	AllowMassMentions bool     `json:"allow_mass_mentions"`
}

type patchWebhookRequest struct {
	Name              *string   `json:"name"`
	AvatarURL         *string   `json:"avatar_url"`
	TargetURL         *string   `json:"target_url"`
	Events            *[]string `json:"events"`
	Enabled           *bool     `json:"enabled"`
	AllowMassMentions *bool     `json:"allow_mass_mentions"`
}

type consentWebhookRequest struct {
	Approved *bool `json:"approved"`
}

type incomingWebhookRequest struct {
	SchemaVersion string                     `json:"schema_version"`
	Text          string                     `json:"text"`
	ExternalID    string                     `json:"external_id"`
	Metadata      map[string]string          `json:"metadata"`
	Attachments   []domain.WebhookAttachment `json:"attachments"`
}

type testWebhookResponse struct {
	Success    bool   `json:"success"`
	StatusCode int    `json:"status_code,omitempty"`
	LatencyMs  int    `json:"latency_ms"`
	Error      string `json:"error,omitempty"`
}

func (h *WebhookHandler) ListChannel(w http.ResponseWriter, r *http.Request) {
	h.list(w, r, true)
}

func (h *WebhookHandler) ListDM(w http.ResponseWriter, r *http.Request) {
	h.list(w, r, false)
}

func (h *WebhookHandler) CreateChannel(w http.ResponseWriter, r *http.Request) {
	h.create(w, r, true)
}

func (h *WebhookHandler) CreateDM(w http.ResponseWriter, r *http.Request) {
	h.create(w, r, false)
}

func (h *WebhookHandler) UpdateChannel(w http.ResponseWriter, r *http.Request) {
	h.update(w, r, true)
}

func (h *WebhookHandler) UpdateDM(w http.ResponseWriter, r *http.Request) {
	h.update(w, r, false)
}

func (h *WebhookHandler) DeleteChannel(w http.ResponseWriter, r *http.Request) {
	h.remove(w, r, true)
}

func (h *WebhookHandler) DeleteDM(w http.ResponseWriter, r *http.Request) {
	h.remove(w, r, false)
}

func (h *WebhookHandler) RotateChannelSecret(w http.ResponseWriter, r *http.Request) {
	h.rotateSecret(w, r, true)
}

func (h *WebhookHandler) RotateDMSecret(w http.ResponseWriter, r *http.Request) {
	h.rotateSecret(w, r, false)
}

func (h *WebhookHandler) TestChannel(w http.ResponseWriter, r *http.Request) {
	h.testWebhook(w, r, true)
}

func (h *WebhookHandler) TestDM(w http.ResponseWriter, r *http.Request) {
	h.testWebhook(w, r, false)
}

func (h *WebhookHandler) DecideDMConsent(w http.ResponseWriter, r *http.Request) {
	scope, ok := h.admitScope(w, r, false, "webhook_consent", true)
	if !ok {
		return
	}
	webhookID, ok := parseWebhookID(w, r)
	if !ok {
		return
	}
	var req consentWebhookRequest
	if !decodeStrictJSON(w, r, &req) {
		return
	}
	if req.Approved == nil {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "approved is required")
		return
	}
	view, err := h.manager.DecideConsent(r.Context(), scope, webhookID, *req.Approved)
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, mapWebhookViewJSON(view))
}

// ReceiveIncoming handles unauthenticated-by-JWT incoming webhook deliveries
// authenticated solely by the per-webhook secret.
func (h *WebhookHandler) ReceiveIncoming(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h.incoming == nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "webhooks not available")
		return
	}
	input, ok := h.parseIncomingInput(w, r)
	if !ok {
		return
	}
	res, err := h.incoming.Deliver(r.Context(), input)
	if err != nil {
		writeIncomingWebhookError(w, err)
		return
	}
	status := http.StatusCreated
	if res.Replayed {
		status = http.StatusOK
		w.Header().Set("Idempotency-Replayed", "true")
	}
	httputil.WriteJSON(w, status, map[string]any{
		"message":  mapIncomingWebhookMessageJSON(res.Message),
		"replayed": res.Replayed,
	})
}

// mapIncomingWebhookMessageJSON omits resolved body_text and webhook_mentions
// from the unauthenticated-by-JWT webhook response so external callers cannot
// use it as an oracle to enumerate member emails, display names, or UUIDs.
// Authenticated history and WebSocket paths continue to emit the full message.
func mapIncomingWebhookMessageJSON(m domain.Message) messageJSON {
	msg := mapToMessageJSON(m)
	msg.BodyText = ""
	msg.WebhookMentions = nil
	return msg
}

func (h *WebhookHandler) parseIncomingInput(w http.ResponseWriter, r *http.Request) (service.IncomingWebhookInput, bool) {
	webhookID, ok := parseWebhookID(w, r)
	if !ok || !h.allowIncomingLimits(w, r, webhookID) || !requireJSONContentType(w, r) {
		return service.IncomingWebhookInput{}, false
	}
	secret := extractWebhookSecret(r)
	if secret == "" {
		if h.metrics != nil {
			h.metrics.IncomingRejected("missing_secret")
		}
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "missing webhook secret")
		return service.IncomingWebhookInput{}, false
	}
	var req incomingWebhookRequest
	if !decodeIncomingJSON(w, r, &req) {
		return service.IncomingWebhookInput{}, false
	}
	externalID, ok := resolveIncomingExternalID(w, r, req.ExternalID)
	if !ok {
		return service.IncomingWebhookInput{}, false
	}
	return service.IncomingWebhookInput{
		WebhookID:       webhookID,
		PresentedSecret: secret,
		SchemaVersion:   req.SchemaVersion,
		Text:            req.Text,
		ExternalID:      externalID,
		Metadata:        req.Metadata,
		Attachments:     req.Attachments,
	}, true
}

func (h *WebhookHandler) list(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_list", false)
	if !ok {
		return
	}
	out, err := h.manager.ListWebhooks(r.Context(), scope)
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	items := make([]webhookViewJSON, len(out.Webhooks))
	for i, view := range out.Webhooks {
		items[i] = mapWebhookViewJSON(view)
	}
	httputil.WriteJSON(w, http.StatusOK, listWebhooksResponse{
		CanManage:           out.CanManage,
		IsDM:                out.IsDM,
		ActiveCount:         out.ActiveCount,
		PendingConsentCount: out.PendingConsentCount,
		Webhooks:            items,
	})
}

func (h *WebhookHandler) create(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_create", true)
	if !ok {
		return
	}
	var req createWebhookRequest
	if !decodeStrictJSON(w, r, &req) {
		return
	}
	out, err := h.manager.CreateWebhook(r.Context(), service.CreateWebhookInput{
		Scope:             scope,
		Direction:         domain.WebhookDirection(strings.TrimSpace(req.Direction)),
		Name:              req.Name,
		AvatarURL:         req.AvatarURL,
		TargetURL:         req.TargetURL,
		Events:            req.Events,
		AllowMassMentions: req.AllowMassMentions,
	})
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	resp := createWebhookResponse{
		Webhook: mapWebhookViewJSON(out.Webhook),
		Secret:  out.Secret,
	}
	if out.Webhook.Webhook.Direction == domain.WebhookDirectionIncoming {
		resp.IncomingURL = "/api/chat/integrations/webhooks/incoming/" + out.Webhook.Webhook.ID
	}
	httputil.WriteJSON(w, http.StatusCreated, resp)
}

func (h *WebhookHandler) update(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_update", true)
	if !ok {
		return
	}
	webhookID, ok := parseWebhookID(w, r)
	if !ok {
		return
	}
	var req patchWebhookRequest
	if !decodeStrictJSON(w, r, &req) {
		return
	}
	in := service.UpdateWebhookInput{
		Scope:             scope,
		WebhookID:         webhookID,
		Name:              req.Name,
		AvatarURL:         req.AvatarURL,
		TargetURL:         req.TargetURL,
		Enabled:           req.Enabled,
		AllowMassMentions: req.AllowMassMentions,
	}
	if req.Events != nil {
		in.HasEvents = true
		in.Events = *req.Events
	}
	view, err := h.manager.UpdateWebhook(r.Context(), in)
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, mapWebhookViewJSON(view))
}

func (h *WebhookHandler) remove(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_delete", false)
	if !ok {
		return
	}
	webhookID, ok := parseWebhookID(w, r)
	if !ok {
		return
	}
	if err := h.manager.DeleteWebhook(r.Context(), scope, webhookID); err != nil {
		writeWebhookError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *WebhookHandler) rotateSecret(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_rotate", false)
	if !ok {
		return
	}
	webhookID, ok := parseWebhookID(w, r)
	if !ok {
		return
	}
	out, err := h.manager.RotateSecret(r.Context(), scope, webhookID)
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	resp := createWebhookResponse{
		Webhook: mapWebhookViewJSON(out.Webhook),
		Secret:  out.Secret,
	}
	if out.Webhook.Webhook.Direction == domain.WebhookDirectionIncoming {
		resp.IncomingURL = "/api/chat/integrations/webhooks/incoming/" + out.Webhook.Webhook.ID
	}
	httputil.WriteJSON(w, http.StatusOK, resp)
}

func (h *WebhookHandler) testWebhook(w http.ResponseWriter, r *http.Request, isChannel bool) {
	scope, ok := h.admitScope(w, r, isChannel, "webhook_test", false)
	if !ok {
		return
	}
	webhookID, ok := parseWebhookID(w, r)
	if !ok {
		return
	}
	res, err := h.manager.TestOutgoingWebhook(r.Context(), scope, webhookID)
	if err != nil {
		writeWebhookError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, testWebhookResponse{
		Success:    res.Success,
		StatusCode: res.StatusCode,
		LatencyMs:  res.LatencyMs,
		Error:      res.Error,
	})
}

func (h *WebhookHandler) admitScope(
	w http.ResponseWriter, r *http.Request, isChannel bool, action string, needsJSON bool,
) (service.WebhookConversationScope, bool) {
	w.Header().Set("Cache-Control", "no-store")
	if h.workspaces == nil || h.manager == nil || h.limiter == nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "webhooks not available")
		return service.WebhookConversationScope{}, false
	}
	actor, ok := h.authorizeManageActor(w, r, action)
	if !ok {
		return service.WebhookConversationScope{}, false
	}
	if needsJSON && !requireJSONContentType(w, r) {
		return service.WebhookConversationScope{}, false
	}
	scope := service.WebhookConversationScope{ActorID: actor}
	if !bindConversationTarget(w, r, isChannel, &scope) {
		return service.WebhookConversationScope{}, false
	}
	ws, err := h.workspaces.GetDefaultWorkspace(r.Context())
	if err != nil {
		writeWebhookError(w, err)
		return service.WebhookConversationScope{}, false
	}
	scope.WorkspaceID = ws.ID
	return scope, true
}

func (h *WebhookHandler) authorizeManageActor(w http.ResponseWriter, r *http.Request, action string) (string, bool) {
	actor := GetContextUserID(r)
	if actor == "" {
		writeUnauthorized(w)
		return "", false
	}
	allowed, err := h.limiter.AllowActionWithLimit(r.Context(), actor, action, webhookManageRateLimit, webhookRateWindowSeconds)
	if err != nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "webhooks not available")
		return "", false
	}
	if !allowed {
		w.Header().Set("Retry-After", "60")
		httputil.WriteError(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
		return "", false
	}
	return actor, true
}

func bindConversationTarget(w http.ResponseWriter, r *http.Request, isChannel bool, scope *service.WebhookConversationScope) bool {
	if isChannel {
		id := r.PathValue("channelID")
		if !validateTargetID(w, id, "channel_id") {
			return false
		}
		scope.ChannelID = id
		return true
	}
	id := r.PathValue("conversationID")
	if !validateTargetID(w, id, "conversation_id") {
		return false
	}
	scope.DMConversationID = id
	return true
}

func parseWebhookID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("webhookID")
	if !validateTargetID(w, id, "webhook_id") {
		return "", false
	}
	return id, true
}

func (h *WebhookHandler) allowIncomingLimits(w http.ResponseWriter, r *http.Request, webhookID string) bool {
	if h.limiter == nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "webhooks not available")
		return false
	}
	ip := clientRemoteIP(r)
	if !h.checkIncomingBudget(w, r, ip, "webhook_incoming_ip", webhookIncomingIPRateLimit, "ip") {
		return false
	}
	return h.checkIncomingBudget(w, r, webhookID, "webhook_incoming_hook", webhookIncomingHookRateLimit, "webhook")
}

func (h *WebhookHandler) checkIncomingBudget(
	w http.ResponseWriter, r *http.Request, key, action string, maxActions int, scope string,
) bool {
	allowed, err := h.limiter.AllowActionWithLimit(r.Context(), key, action, maxActions, webhookRateWindowSeconds)
	if err != nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "webhooks not available")
		return false
	}
	if !allowed {
		if h.metrics != nil {
			h.metrics.IncomingRateLimited(scope)
		}
		w.Header().Set("Retry-After", "60")
		httputil.WriteError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded")
		return false
	}
	return true
}

func clientRemoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return strings.TrimSpace(r.RemoteAddr)
	}
	return "unknown"
}

func extractWebhookSecret(r *http.Request) string {
	if header := strings.TrimSpace(r.Header.Get("X-NChat-Webhook-Secret")); header != "" {
		return header
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if token, ok := strings.CutPrefix(auth, "Bearer "); ok {
		return strings.TrimSpace(token)
	}
	return ""
}

func resolveIncomingExternalID(w http.ResponseWriter, r *http.Request, bodyExternalID string) (string, bool) {
	headerKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	bodyKey := strings.TrimSpace(bodyExternalID)
	if headerKey != "" && bodyKey != "" && headerKey != bodyKey {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "Idempotency-Key conflicts with external_id")
		return "", false
	}
	if headerKey != "" {
		return headerKey, true
	}
	return bodyKey, true
}

func decodeIncomingJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxIncomingWebhookBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request body")
		return false
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request body")
		return false
	}
	return true
}

func mapWebhookViewJSON(view service.WebhookView) webhookViewJSON {
	h := view.Webhook
	events := make([]string, len(h.Events))
	for i, ev := range h.Events {
		events[i] = string(ev)
	}
	out := webhookViewJSON{
		ID:                  h.ID,
		Direction:           string(h.Direction),
		Name:                h.Name,
		AvatarURL:           h.AvatarURL,
		TargetURL:           h.TargetURL,
		Events:              events,
		CredentialHint:      h.CredentialHint,
		Enabled:             h.Enabled,
		AllowMassMentions:   h.AllowMassMentions,
		ConsentStatus:       string(h.ConsentStatus),
		ConsentedBy:         h.ConsentedBy,
		Health:              string(h.Health),
		ConsecutiveFailures: h.ConsecutiveFailures,
		LastDeliveryError:   h.LastDeliveryError,
		CreatedBy:           h.CreatedBy,
		CreatedAt:           h.CreatedAt.UTC().Format(time.RFC3339),
		UpdatedAt:           h.UpdatedAt.UTC().Format(time.RFC3339),
		CanEdit:             view.CanEdit,
		CanDelete:           view.CanDelete,
		CanDecideConsent:    view.CanDecideConsent,
	}
	if !h.LastDeliveryAt.IsZero() {
		ts := h.LastDeliveryAt.UTC().Format(time.RFC3339)
		out.LastDeliveryAt = &ts
	}
	if h.LastDeliveryStatus > 0 {
		status := h.LastDeliveryStatus
		out.LastDeliveryStatus = &status
	}
	if !h.NextRetryAt.IsZero() {
		ts := h.NextRetryAt.UTC().Format(time.RFC3339)
		out.NextRetryAt = &ts
	}
	return out
}

func writeWebhookError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, domain.ErrNotFound):
		httputil.WriteError(w, http.StatusNotFound, httputil.ErrCodeNotFound, "not found")
	case errors.Is(err, domain.ErrForbidden):
		httputil.WriteError(w, http.StatusForbidden, httputil.ErrCodeForbidden, "forbidden")
	case errors.Is(err, domain.ErrConflict):
		httputil.WriteError(w, http.StatusConflict, httputil.ErrCodeConflict, "webhook limit reached")
	case errors.Is(err, domain.ErrInvalidInput):
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid webhook request")
	case errors.Is(err, service.ErrWebhookEncryptionUnavailable):
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "outgoing webhook encryption is not configured")
	default:
		httputil.WriteError(w, http.StatusInternalServerError, httputil.ErrCodeInternal, "internal error")
	}
}

func writeIncomingWebhookError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, service.ErrWebhookUnauthorized):
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
	case errors.Is(err, service.ErrWebhookInactive):
		httputil.WriteError(w, http.StatusForbidden, httputil.ErrCodeForbidden, "webhook is inactive")
	case errors.Is(err, service.ErrWebhookRateLimited):
		w.Header().Set("Retry-After", "60")
		httputil.WriteError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded")
	case errors.Is(err, domain.ErrNotFound):
		httputil.WriteError(w, http.StatusNotFound, httputil.ErrCodeNotFound, "not found")
	case errors.Is(err, domain.ErrInvalidInput):
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid webhook payload")
	default:
		httputil.WriteError(w, http.StatusInternalServerError, httputil.ErrCodeInternal, "internal error")
	}
}
