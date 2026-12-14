package domain

import "time"

type CallType string

const (
	CallTypeAudio CallType = "audio"
	CallTypeVideo CallType = "video"
)

func (t CallType) Valid() bool {
	return t == CallTypeAudio || t == CallTypeVideo
}

type CallTargetType string

const (
	CallTargetUser    CallTargetType = "user"
	CallTargetChannel CallTargetType = "channel"
	CallTargetDM      CallTargetType = "dm"
	// CallTargetMeeting is a scheduled meeting's call (issue #1060): a
	// resource call whose target is the meeting, admitted by the meeting's own
	// rules rather than by a conversation's membership.
	CallTargetMeeting CallTargetType = "meeting"
)

func (t CallTargetType) Valid() bool {
	return t == CallTargetUser || t.Resource()
}

// Resource reports whether t names a shared room people join and leave, rather
// than a direct call between two people.
func (t CallTargetType) Resource() bool {
	return t == CallTargetChannel || t == CallTargetDM || t == CallTargetMeeting
}

type CallStatus string

const (
	CallStatusRinging   CallStatus = "ringing"
	CallStatusActive    CallStatus = "active"
	CallStatusDeclined  CallStatus = "declined"
	CallStatusCancelled CallStatus = "cancelled"
	CallStatusTimedOut  CallStatus = "timed_out"
	CallStatusEnded     CallStatus = "ended"
)

func (s CallStatus) Valid() bool {
	switch s {
	case CallStatusRinging, CallStatusActive, CallStatusDeclined,
		CallStatusCancelled, CallStatusTimedOut, CallStatusEnded:
		return true
	default:
		return false
	}
}

func (s CallStatus) Terminal() bool {
	return s == CallStatusDeclined || s == CallStatusCancelled ||
		s == CallStatusTimedOut || s == CallStatusEnded
}

type Call struct {
	ID          string
	WorkspaceID string
	RequestID   string
	CallerID    string
	CalleeID    string
	TargetType  CallTargetType
	TargetID    string
	Type        CallType
	Status      CallStatus
	Version     int64
	CreatedAt   time.Time
	UpdatedAt   time.Time
	ExpiresAt   time.Time
	AcceptedAt  *time.Time
	EndedAt     *time.Time
}

func (c Call) IsParticipant(userID string) bool {
	return c.IsDirect() && (userID == c.CallerID || userID == c.CalleeID)
}

func (c Call) IsDirect() bool {
	return c.TargetType == CallTargetUser || (c.TargetType == "" && c.CalleeID != "")
}

func (c Call) IsResource() bool {
	return c.TargetType.Resource()
}
