package domain

import (
	"fmt"
	"time"
)

// When a meeting's call may be entered (issue #1060). Scheduling a meeting
// creates no room: its call starts with the first person admitted inside this
// window and ends when the last one leaves, so no room sits open for days.
const (
	// MeetingJoinLead is how early anyone allowed to join may enter, the same
	// fifteen minutes in which the card counts down and offers Entrar.
	MeetingJoinLead = 15 * time.Minute
	// MeetingHostJoinLead is how early the organizer and cohosts may open the
	// room, to set it up before the others arrive.
	MeetingHostJoinLead = 60 * time.Minute
	// MeetingJoinGrace keeps the room enterable after the scheduled end, for a
	// meeting that runs over. Staying in a call is never cut by the window:
	// it only decides admissions.
	MeetingJoinGrace = 30 * time.Minute
)

// ErrMeetingJoinNotOpen is a join outside the meeting's window, told only to
// someone who may see the meeting.
var ErrMeetingJoinNotOpen = fmt.Errorf("%w: meeting is not open to join now", ErrConflict)

// MeetingJoinWindow is when actor a may enter m's call: from the lead their
// role allows before the start until the grace after the end.
func MeetingJoinWindow(m Meeting, a MeetingActor) (opens, closes time.Time) {
	lead := MeetingJoinLead
	if meetingRoleAllows(meetingParticipant(m, a), MeetingCapabilityUpdate) {
		lead = MeetingHostJoinLead
	}
	return m.StartsAt.Add(-lead), m.EndsAt.Add(MeetingJoinGrace)
}

// AuthorizeMeetingCallAdmission decides whether a enters m's call at now: the
// meeting:join capability (visibility and an open meeting) and the window.
// An actor who may not see m gets ErrNotFound, as from AuthorizeMeeting, so the
// window reveals nothing to them.
func AuthorizeMeetingCallAdmission(m Meeting, a MeetingActor, now time.Time) error {
	if err := AuthorizeMeeting(m, a, MeetingCapabilityJoin); err != nil {
		return err
	}
	opens, closes := MeetingJoinWindow(m, a)
	if now.Before(opens) || !now.Before(closes) {
		return ErrMeetingJoinNotOpen
	}
	return nil
}
