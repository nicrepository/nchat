package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
)

type notificationCenterService interface {
	Summary(ctx context.Context, principal domain.Principal) (domain.NotificationSummary, error)
	List(ctx context.Context, principal domain.Principal, limit int, unreadOnly bool) ([]domain.NotificationItem, error)
	MarkRead(ctx context.Context, principal domain.Principal, notificationID string) (domain.NotificationSummary, error)
	MarkAllRead(ctx context.Context, principal domain.Principal) (int64, domain.NotificationSummary, error)
}

// NotificationCenterHandler serves the Notification Center HTTP endpoints (issue #796).
type NotificationCenterHandler struct {
	service notificationCenterService
}

// NewNotificationCenterHandler constructs a NotificationCenterHandler.
func NewNotificationCenterHandler(service notificationCenterService) *NotificationCenterHandler {
	return &NotificationCenterHandler{service: service}
}

type priorityCountsView struct {
	High   int `json:"high"`
	Normal int `json:"normal"`
	Low    int `json:"low"`
}

type notificationSummaryView struct {
	UnreadCount int                `json:"unread_count"`
	ByPriority  priorityCountsView `json:"by_priority"`
}

type notificationItemView struct {
	ID                string     `json:"id"`
	Kind              string     `json:"kind"`
	Priority          string     `json:"priority"`
	SourceType        string     `json:"source_type"`
	MessageID         string     `json:"message_id"`
	ChannelID         string     `json:"channel_id,omitempty"`
	DMConversationID  string     `json:"dm_conversation_id,omitempty"`
	OccurredAt        time.Time  `json:"occurred_at"`
	ReadAt            *time.Time `json:"read_at"`
	SenderID          string     `json:"sender_id,omitempty"`
	SenderDisplayName string     `json:"sender_display_name,omitempty"`
	SenderAvatarURL   string     `json:"sender_avatar_url,omitempty"`
	ConversationName  string     `json:"conversation_name,omitempty"`
	IsGroupDM         bool       `json:"is_group_dm,omitempty"`
	BodyPreview       string     `json:"body_preview,omitempty"`
	HasAttachments    bool       `json:"has_attachments,omitempty"`
	MessageRemoved    bool       `json:"message_removed,omitempty"`
}

type notificationListView struct {
	Notifications []notificationItemView `json:"notifications"`
}

type markAllReadView struct {
	MarkedCount int64              `json:"marked_count"`
	UnreadCount int                `json:"unread_count"`
	ByPriority  priorityCountsView `json:"by_priority"`
}

func newSummaryView(summary domain.NotificationSummary) notificationSummaryView {
	return notificationSummaryView{
		UnreadCount: summary.UnreadCount,
		ByPriority: priorityCountsView{
			High:   summary.ByPriority.High,
			Normal: summary.ByPriority.Normal,
			Low:    summary.ByPriority.Low,
		},
	}
}

func newItemView(item domain.NotificationItem) notificationItemView {
	return notificationItemView{
		ID:                item.ID,
		Kind:              item.Kind,
		Priority:          item.Priority,
		SourceType:        item.SourceType,
		MessageID:         item.MessageID,
		ChannelID:         item.ChannelID,
		DMConversationID:  item.DMConversationID,
		OccurredAt:        item.OccurredAt,
		ReadAt:            item.ReadAt,
		SenderID:          item.SenderID,
		SenderDisplayName: item.SenderDisplayName,
		SenderAvatarURL:   item.SenderAvatarURL,
		ConversationName:  item.ConversationName,
		IsGroupDM:         item.IsGroupDM,
		BodyPreview:       item.BodyPreview,
		HasAttachments:    item.HasAttachments,
		MessageRemoved:    item.MessageRemoved,
	}
}

// Summary handles GET /api/notifications/summary.
func (h *NotificationCenterHandler) Summary(w http.ResponseWriter, r *http.Request) {
	principal, ok := requirePrincipal(w, r)
	if !ok {
		return
	}
	summary, err := h.service.Summary(r.Context(), principal)
	if err != nil {
		writeNotificationCenterError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, newSummaryView(summary))
}

// List handles GET /api/notifications.
func (h *NotificationCenterHandler) List(w http.ResponseWriter, r *http.Request) {
	principal, ok := requirePrincipal(w, r)
	if !ok {
		return
	}
	limit, unreadOnly, ok := parseListParams(w, r)
	if !ok {
		return
	}
	items, err := h.service.List(r.Context(), principal, limit, unreadOnly)
	if err != nil {
		writeNotificationCenterError(w, err)
		return
	}
	views := make([]notificationItemView, 0, len(items))
	for _, item := range items {
		views = append(views, newItemView(item))
	}
	httputil.WriteJSON(w, http.StatusOK, notificationListView{Notifications: views})
}

// MarkRead handles POST /api/notifications/{notificationID}/read.
func (h *NotificationCenterHandler) MarkRead(w http.ResponseWriter, r *http.Request) {
	principal, ok := requirePrincipal(w, r)
	if !ok {
		return
	}
	notificationID := r.PathValue("notificationID")
	if !validSubscriptionID(notificationID) {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest,
			"notification_id must be a valid UUID")
		return
	}
	summary, err := h.service.MarkRead(r.Context(), principal, notificationID)
	if err != nil {
		writeNotificationCenterError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, newSummaryView(summary))
}

// MarkAllRead handles POST /api/notifications/read-all.
func (h *NotificationCenterHandler) MarkAllRead(w http.ResponseWriter, r *http.Request) {
	principal, ok := requirePrincipal(w, r)
	if !ok {
		return
	}
	markedCount, summary, err := h.service.MarkAllRead(r.Context(), principal)
	if err != nil {
		writeNotificationCenterError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, markAllReadView{
		MarkedCount: markedCount,
		UnreadCount: summary.UnreadCount,
		ByPriority: priorityCountsView{
			High:   summary.ByPriority.High,
			Normal: summary.ByPriority.Normal,
			Low:    summary.ByPriority.Low,
		},
	})
}

func parseListParams(w http.ResponseWriter, r *http.Request) (int, bool, bool) {
	query := r.URL.Query()
	limit := domain.DefaultNotificationListLimit
	if rawLimit := query.Get("limit"); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed <= 0 {
			httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest,
				"limit must be a positive integer")
			return 0, false, false
		}
		limit = parsed
	}
	unreadOnly := false
	if rawUnread := query.Get("unread_only"); rawUnread != "" {
		parsed, err := strconv.ParseBool(rawUnread)
		if err != nil {
			httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest,
				"unread_only must be a boolean")
			return 0, false, false
		}
		unreadOnly = parsed
	}
	return limit, unreadOnly, true
}

func writeNotificationCenterError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, domain.ErrInvalidNotificationID):
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest,
			"notification_id must be a valid UUID")
	case errors.Is(err, domain.ErrNotificationNotFound):
		httputil.WriteError(w, http.StatusNotFound, httputil.ErrCodeNotFound, "not found")
	default:
		writePushError(w, err)
	}
}
