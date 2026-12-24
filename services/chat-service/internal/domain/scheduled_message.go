package domain

import (
	"fmt"
	"time"
)

// ScheduledMessage is a message its author wrote now and asked to send at
// SendAt (issue #1367). Only the author ever sees it; it becomes an ordinary
// message, through the ordinary send path, when it is delivered.
type ScheduledMessage struct {
	ID            string
	WorkspaceID   string
	SenderID      string
	TargetType    string // "channel" or "dm"
	TargetID      string
	BodyText      string
	BodyFormat    MessageBodyFormat
	Priority      MessagePriority
	SendAt        time.Time
	Status        string // "scheduled", "sending" or "failed"
	FailureReason string // set only when Status is "failed"
	Attempts      int
	ClaimToken    string // set on a claimed row; settles only that claim
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

const (
	ScheduledTargetChannel = "channel"
	ScheduledTargetDM      = "dm"

	ScheduledStatusScheduled = "scheduled"
	ScheduledStatusSending   = "sending"
	ScheduledStatusFailed    = "failed"

	ScheduledFailureNoAccess    = "no_access"
	ScheduledFailureInvalid     = "invalid"
	ScheduledFailureBlockedLink = "blocked_link"
	ScheduledFailureUnavailable = "unavailable"
)

var (
	// ErrScheduledLimit: the author already has the most scheduled messages allowed.
	ErrScheduledLimit = fmt.Errorf("%w: scheduled message limit reached", ErrConflict)
	// ErrScheduledSending: the dispatcher holds the row right now.
	ErrScheduledSending = fmt.Errorf("%w: scheduled message is being sent", ErrConflict)
)
