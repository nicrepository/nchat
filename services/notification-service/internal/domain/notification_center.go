package domain

import (
	"errors"
	"time"
)

const (
	// DefaultNotificationListLimit bounds the Notification Center list when a
	// client omits ?limit=.
	DefaultNotificationListLimit = 30
	// MaxNotificationListLimit prevents unbounded query reads from the list API.
	MaxNotificationListLimit = 100
)

var (
	// ErrNotificationNotFound reports that no relevant notification with the
	// requested ID belongs to the authenticated principal.
	ErrNotificationNotFound = errors.New("notification center: not found")
	// ErrInvalidNotificationID reports a malformed notification identifier.
	ErrInvalidNotificationID = errors.New("notification center: invalid notification id")
)

// PriorityCounts breaks down unread notifications by outbox priority.
type PriorityCounts struct {
	High   int
	Normal int
	Low    int
}

// NotificationSummary holds the authoritative unread count for one principal.
type NotificationSummary struct {
	UnreadCount int
	ByPriority  PriorityCounts
}

// NotificationItem is one Notification Center entry derived from chat.notification_outbox.
// It contains structural references only — never message bodies or sender PII.
type NotificationItem struct {
	ID               string
	Kind             string
	Priority         string
	SourceType       string
	MessageID        string
	ChannelID        string
	DMConversationID string
	OccurredAt       time.Time
	ReadAt           *time.Time
}

// NormalizeNotificationListLimit clamps a requested list size to [1, MaxNotificationListLimit].
func NormalizeNotificationListLimit(limit int) int {
	if limit <= 0 {
		return DefaultNotificationListLimit
	}
	if limit > MaxNotificationListLimit {
		return MaxNotificationListLimit
	}
	return limit
}
