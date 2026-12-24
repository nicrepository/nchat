package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// Issue #1367: one person's scheduled messages. Every route answers only for
// the authenticated author; someone else's id is a plain 404.

const (
	scheduledWriteRateLimit     = 60
	scheduledRateWindowSeconds  = 60
	errCodeScheduledLimit       = "scheduled_limit_reached"
	errCodeScheduledSending     = "scheduled_message_sending"
	scheduledActionWrite        = "scheduled_message_write"
	scheduledTargetParamChannel = "channelID"
	scheduledTargetParamDM      = "conversationID"
)

type scheduledMessageManager interface {
	Schedule(context.Context, service.ScheduleMessageInput) (domain.ScheduledMessage, error)
	List(ctx context.Context, workspaceID, senderID, targetType, targetID string) ([]domain.ScheduledMessage, error)
	Update(context.Context, service.UpdateScheduledMessageInput) (domain.ScheduledMessage, error)
	Cancel(ctx context.Context, id, senderID string) error
	SendNow(ctx context.Context, id, senderID string) (domain.Message, error)
}

type ScheduledMessageHandler struct {
	workspaces workspaceResolver
	manager    scheduledMessageManager
	limiter    actionRateLimiter
}

func NewScheduledMessageHandler(
	workspaces workspaceResolver, manager scheduledMessageManager, limiter actionRateLimiter,
) *ScheduledMessageHandler {
	return &ScheduledMessageHandler{workspaces: workspaces, manager: manager, limiter: limiter}
}

type scheduledMessageRequest struct {
	BodyText   string `json:"body_text"`
	BodyFormat string `json:"body_format"`
	Priority   string `json:"priority"`
	SendAt     string `json:"send_at"`
}

type scheduledMessageJSON struct {
	ID            string `json:"id"`
	TargetType    string `json:"target_type"`
	TargetID      string `json:"target_id"`
	BodyText      string `json:"body_text"`
	BodyFormat    string `json:"body_format"`
	Priority      string `json:"priority"`
	SendAt        string `json:"send_at"`
	Status        string `json:"status"`
	FailureReason string `json:"failure_reason,omitempty"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
}

type scheduledListJSON struct {
	ScheduledMessages []scheduledMessageJSON `json:"scheduled_messages"`
}

func mapScheduledJSON(m domain.ScheduledMessage) scheduledMessageJSON {
	return scheduledMessageJSON{
		ID: m.ID, TargetType: m.TargetType, TargetID: m.TargetID,
		BodyText: m.BodyText, BodyFormat: string(m.BodyFormat), Priority: string(m.Priority),
		SendAt: m.SendAt.UTC().Format(time.RFC3339), Status: m.Status, FailureReason: m.FailureReason,
		CreatedAt: m.CreatedAt.UTC().Format(time.RFC3339), UpdatedAt: m.UpdatedAt.UTC().Format(time.RFC3339),
	}
}

func (h *ScheduledMessageHandler) ListChannel(w http.ResponseWriter, r *http.Request) {
	h.list(w, r, domain.ScheduledTargetChannel, scheduledTargetParamChannel)
}

func (h *ScheduledMessageHandler) ListDM(w http.ResponseWriter, r *http.Request) {
	h.list(w, r, domain.ScheduledTargetDM, scheduledTargetParamDM)
}

func (h *ScheduledMessageHandler) CreateChannel(w http.ResponseWriter, r *http.Request) {
	h.create(w, r, domain.ScheduledTargetChannel, scheduledTargetParamChannel)
}

func (h *ScheduledMessageHandler) CreateDM(w http.ResponseWriter, r *http.Request) {
	h.create(w, r, domain.ScheduledTargetDM, scheduledTargetParamDM)
}

// target reads the author, the workspace and the conversation of a list or create.
func (h *ScheduledMessageHandler) target(w http.ResponseWriter, r *http.Request, param string) (string, string, string, bool) {
	userID, ok := h.author(w, r)
	if !ok {
		return "", "", "", false
	}
	targetID := r.PathValue(param)
	if !validateTargetID(w, targetID, "target_id") {
		return "", "", "", false
	}
	ws, err := h.workspaces.GetDefaultWorkspace(r.Context())
	if err != nil {
		writeScheduledError(w, err)
		return "", "", "", false
	}
	return userID, ws.ID, targetID, true
}

func (h *ScheduledMessageHandler) list(w http.ResponseWriter, r *http.Request, targetType, param string) {
	userID, workspaceID, targetID, ok := h.target(w, r, param)
	if !ok {
		return
	}
	items, err := h.manager.List(r.Context(), workspaceID, userID, targetType, targetID)
	if err != nil {
		writeScheduledError(w, err)
		return
	}
	out := scheduledListJSON{ScheduledMessages: make([]scheduledMessageJSON, len(items))}
	for i, m := range items {
		out.ScheduledMessages[i] = mapScheduledJSON(m)
	}
	httputil.WriteJSON(w, http.StatusOK, out)
}

func (h *ScheduledMessageHandler) create(w http.ResponseWriter, r *http.Request, targetType, param string) {
	if !h.admitWrite(w, r) {
		return
	}
	userID, workspaceID, targetID, ok := h.target(w, r, param)
	if !ok {
		return
	}
	req, sendAt, ok := decodeScheduledRequest(w, r)
	if !ok {
		return
	}
	m, err := h.manager.Schedule(r.Context(), service.ScheduleMessageInput{
		WorkspaceID: workspaceID, SenderID: userID, TargetType: targetType, TargetID: targetID,
		BodyText: req.BodyText, BodyFormat: domain.MessageBodyFormat(req.BodyFormat),
		Priority: domain.MessagePriority(req.Priority), SendAt: sendAt,
	})
	if err != nil {
		writeScheduledError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusCreated, mapScheduledJSON(m))
}

func (h *ScheduledMessageHandler) Update(w http.ResponseWriter, r *http.Request) {
	if !h.admitWrite(w, r) {
		return
	}
	userID, id, ok := h.authorAndID(w, r)
	if !ok {
		return
	}
	req, sendAt, ok := decodeScheduledRequest(w, r)
	if !ok {
		return
	}
	m, err := h.manager.Update(r.Context(), service.UpdateScheduledMessageInput{
		ID: id, SenderID: userID, BodyText: req.BodyText, BodyFormat: domain.MessageBodyFormat(req.BodyFormat),
		Priority: domain.MessagePriority(req.Priority), SendAt: sendAt,
	})
	if err != nil {
		writeScheduledError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, mapScheduledJSON(m))
}

func (h *ScheduledMessageHandler) Cancel(w http.ResponseWriter, r *http.Request) {
	if !h.admitWrite(w, r) {
		return
	}
	userID, id, ok := h.authorAndID(w, r)
	if !ok {
		return
	}
	if err := h.manager.Cancel(r.Context(), id, userID); err != nil {
		writeScheduledError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// SendNow is a send: its route goes through the RF-19 send budget, and its
// errors are the send's own (a blocked link reads exactly as it would).
func (h *ScheduledMessageHandler) SendNow(w http.ResponseWriter, r *http.Request) {
	userID, id, ok := h.authorAndID(w, r)
	if !ok {
		return
	}
	msg, err := h.manager.SendNow(r.Context(), id, userID)
	switch {
	case errors.Is(err, domain.ErrScheduledSending):
		writeScheduledError(w, err)
	case err != nil:
		mapServiceError(w, err)
	default:
		httputil.WriteJSON(w, http.StatusCreated, mapToMessageJSON(msg))
	}
}

func (h *ScheduledMessageHandler) author(w http.ResponseWriter, r *http.Request) (string, bool) {
	w.Header().Set("Cache-Control", "no-store")
	if h.workspaces == nil || h.manager == nil || h.limiter == nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "scheduled messages not available")
		return "", false
	}
	userID := GetContextUserID(r)
	if userID == "" {
		writeUnauthorized(w)
		return "", false
	}
	return userID, true
}

func (h *ScheduledMessageHandler) authorAndID(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	userID, ok := h.author(w, r)
	if !ok {
		return "", "", false
	}
	id := r.PathValue("scheduledID")
	if !validateTargetID(w, id, "scheduled_id") {
		return "", "", false
	}
	return userID, id, true
}

func (h *ScheduledMessageHandler) admitWrite(w http.ResponseWriter, r *http.Request) bool {
	userID, ok := h.author(w, r)
	if !ok {
		return false
	}
	allowed, err := h.limiter.AllowActionWithLimit(r.Context(), userID, scheduledActionWrite,
		scheduledWriteRateLimit, scheduledRateWindowSeconds)
	if err != nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "scheduled messages not available")
		return false
	}
	if !allowed {
		w.Header().Set("Retry-After", "60")
		httputil.WriteError(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
		return false
	}
	return true
}

func decodeScheduledRequest(w http.ResponseWriter, r *http.Request) (scheduledMessageRequest, time.Time, bool) {
	var req scheduledMessageRequest
	if !requireJSONContentType(w, r) {
		return req, time.Time{}, false
	}
	if !decodeStrictJSON(w, r, &req) {
		return req, time.Time{}, false
	}
	sendAt, err := time.Parse(time.RFC3339, strings.TrimSpace(req.SendAt))
	if err != nil {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid send_at")
		return req, time.Time{}, false
	}
	return req, sendAt, true
}

func writeScheduledError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, domain.ErrScheduledLimit):
		httputil.WriteError(w, http.StatusConflict, errCodeScheduledLimit, "scheduled message limit reached")
	case errors.Is(err, domain.ErrScheduledSending):
		httputil.WriteError(w, http.StatusConflict, errCodeScheduledSending, "scheduled message is being sent")
	case errors.Is(err, domain.ErrInvalidInput):
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request")
	case errors.Is(err, domain.ErrNotFound), errors.Is(err, domain.ErrForbidden), errors.Is(err, domain.ErrMemberInactive):
		httputil.WriteError(w, http.StatusNotFound, httputil.ErrCodeNotFound, "not found")
	default:
		httputil.WriteError(w, http.StatusInternalServerError, httputil.ErrCodeInternal, "internal error")
	}
}
