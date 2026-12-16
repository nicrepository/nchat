package domain

import (
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultNotificationListLimit bounds the Notification Center list when a
	// client omits ?limit=.
	DefaultNotificationListLimit = 30
	// MaxNotificationListLimit prevents unbounded query reads from the list API.
	MaxNotificationListLimit = 100
	// MaxNotificationPreviewRunes bounds rendered notification body previews.
	MaxNotificationPreviewRunes = 180
)

var (
	// ErrNotificationNotFound reports that no relevant notification with the
	// requested ID belongs to the authenticated principal.
	ErrNotificationNotFound = errors.New("notification center: not found")
	// ErrInvalidNotificationID reports a malformed notification identifier.
	ErrInvalidNotificationID = errors.New("notification center: invalid notification id")
)

var mentionTokenRe = regexp.MustCompile(`@\[((?:\\.|[^\\[\]])+)]\(mention:(?:user|channel|all):[0-9a-fA-F-]{36}\)`)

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
// Presentation fields are populated only when authorized for the recipient at read time.
type NotificationItem struct {
	ID                string
	Kind              string
	Priority          string
	SourceType        string
	MessageID         string
	ChannelID         string
	DMConversationID  string
	OccurredAt        time.Time
	ReadAt            *time.Time
	SenderID          string
	SenderDisplayName string
	SenderAvatarURL   string
	ConversationName  string
	IsGroupDM         bool
	BodyPreview       string
	HasAttachments    bool
	MessageRemoved    bool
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

// SanitizeNotificationPreview converts raw chat markdown/mention tokens into a
// single-line plain-text preview bounded to maxRunes runes. Control and format
// characters (including bidirectional overrides) are removed.
func SanitizeNotificationPreview(raw string, maxRunes int) string {
	if maxRunes <= 0 || raw == "" {
		return ""
	}
	resolved := mentionTokenRe.ReplaceAllStringFunc(raw, func(token string) string {
		matches := mentionTokenRe.FindStringSubmatch(token)
		if len(matches) < 2 {
			return token
		}
		return "@" + unescapeLabel(matches[1])
	})
	cleaned := collapseSingleLine(resolved)
	if cleaned == "" || utf8.RuneCountInString(cleaned) <= maxRunes {
		return cleaned
	}
	if maxRunes == 1 {
		return "…"
	}
	runes := []rune(cleaned)
	return strings.TrimRight(string(runes[:maxRunes-1]), " ") + "…"
}

func unescapeLabel(label string) string {
	var out strings.Builder
	out.Grow(len(label))
	escaped := false
	for _, r := range label {
		if !escaped && r == '\\' {
			escaped = true
			continue
		}
		out.WriteRune(r)
		escaped = false
	}
	return out.String()
}

func collapseSingleLine(value string) string {
	var out strings.Builder
	out.Grow(len(value))
	space := false
	for _, r := range strings.ToValidUTF8(value, "") {
		switch {
		case unicode.IsSpace(r):
			space = out.Len() > 0
		case unicode.IsControl(r) || unicode.Is(unicode.Cf, r):
			// Drop control and invisible format/bidi characters outright.
		default:
			if space {
				out.WriteRune(' ')
				space = false
			}
			out.WriteRune(r)
		}
	}
	return out.String()
}
