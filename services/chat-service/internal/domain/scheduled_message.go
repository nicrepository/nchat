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
	ClaimID       string // set on a claimed row; settles only that claim
	CreatedAt     time.Time
	UpdatedAt     time.Time

	ScheduledExtras

	// What the extras point at, as the author may see it now. Filled for the
	// author's own reads, never for the dispatcher. An attachment that is gone
	// is absent; a message that can no longer be read is not Available.
	Attachments []MessageAttachment
	Parent      *MessageReference
	Referenced  *MessageReference
}

// ScheduledExtras is what a scheduled message carries besides its text
// (issue #1395), with the meaning each field has on an ordinary send.
type ScheduledExtras struct {
	ParentMessageID         string
	ReferencedMessageID     string
	AttachmentIDs           []string
	AcknowledgementRequired bool
	PersistentNotifications bool
}

// Any reports whether the message is more than its text and priority.
func (e ScheduledExtras) Any() bool {
	return e.HasReference() || len(e.AttachmentIDs) > 0 || e.AcknowledgementRequired || e.PersistentNotifications
}

// HasReference reports whether the message answers or quotes another one.
func (e ScheduledExtras) HasReference() bool {
	return e.ParentMessageID != "" || e.ReferencedMessageID != ""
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
	ScheduledFailureAttachment  = "attachment"
	ScheduledFailureReference   = "reference"
)

var (
	// ErrScheduledLimit: the author already has the most scheduled messages allowed.
	ErrScheduledLimit = fmt.Errorf("%w: scheduled message limit reached", ErrConflict)
	// ErrScheduledSending: the dispatcher holds the row right now.
	ErrScheduledSending = fmt.Errorf("%w: scheduled message is being sent", ErrConflict)
)
