package domain_test

import (
	"errors"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// Issue #1060. Anyone who may join enters from fifteen minutes before the
// start; the organizer and cohosts from an hour before, to open the room; and
// everyone until thirty minutes after the end. Each boundary is exact.
func TestMeetingCallAdmissionWindow(t *testing.T) {
	m := policyMeeting(t, domain.MeetingJoinConversationMembers)
	organizer := policyActor{meetingOrganizer, meetingWorkspace, domain.WorkspaceRoleMember, domain.MemberStatusActive, domain.MeetingRoleOrganizer, true}
	start, end := m.StartsAt, m.EndsAt
	cases := []struct {
		name  string
		actor policyActor
		at    time.Time
		want  error
	}{
		{"attendee just before its lead", member(policyAttendee, domain.MeetingRoleAttendee, true), start.Add(-domain.MeetingJoinLead - time.Nanosecond), domain.ErrMeetingJoinNotOpen},
		{"attendee at its lead", member(policyAttendee, domain.MeetingRoleAttendee, true), start.Add(-domain.MeetingJoinLead), nil},
		{"reader admitted by policy at the start", member(policyMember, "", true), start, nil},
		{"cohost an hour early", member(policyCohost, domain.MeetingRoleCohost, true), start.Add(-domain.MeetingHostJoinLead), nil},
		{"cohost just before its lead", member(policyCohost, domain.MeetingRoleCohost, true), start.Add(-domain.MeetingHostJoinLead - time.Nanosecond), domain.ErrMeetingJoinNotOpen},
		{"organizer an hour early", organizer, start.Add(-domain.MeetingHostJoinLead), nil},
		{"attendee half an hour early", member(policyAttendee, domain.MeetingRoleAttendee, true), start.Add(-30 * time.Minute), domain.ErrMeetingJoinNotOpen},
		{"anyone just before the grace ends", member(policyAttendee, domain.MeetingRoleAttendee, true), end.Add(domain.MeetingJoinGrace - time.Nanosecond), nil},
		{"anyone once the grace ended", organizer, end.Add(domain.MeetingJoinGrace), domain.ErrMeetingJoinNotOpen},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := domain.AuthorizeMeetingCallAdmission(m, tc.actor.build(m), tc.at)
			if !errors.Is(err, tc.want) || (tc.want == nil && err != nil) {
				t.Fatalf("admission = %v, want %v", err, tc.want)
			}
		})
	}
}

// The window never speaks to someone who may not see the meeting, and never
// opens a meeting that is over.
func TestMeetingCallAdmissionComesAfterVisibilityAndStatus(t *testing.T) {
	m := policyMeeting(t, domain.MeetingJoinInvitedOnly)
	early := m.StartsAt.Add(-24 * time.Hour)
	if err := domain.AuthorizeMeetingCallAdmission(m, member(policyOther, "", true).build(m), early); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("outsider = %v, want ErrNotFound whatever the time", err)
	}
	for _, status := range []domain.MeetingStatus{domain.MeetingStatusCancelled, domain.MeetingStatusEnded} {
		m.Status = status
		err := domain.AuthorizeMeetingCallAdmission(m, member(policyAttendee, domain.MeetingRoleAttendee, true).build(m), m.StartsAt)
		if !errors.Is(err, domain.ErrMeetingInvalidState) {
			t.Fatalf("%s meeting = %v, want ErrMeetingInvalidState", status, err)
		}
	}
}

func TestMeetingJoinWindowFollowsTheRole(t *testing.T) {
	m := policyMeeting(t, domain.MeetingJoinConversationMembers)
	opens, closes := domain.MeetingJoinWindow(m, member(policyAttendee, domain.MeetingRoleAttendee, true).build(m))
	if !opens.Equal(m.StartsAt.Add(-domain.MeetingJoinLead)) || !closes.Equal(m.EndsAt.Add(domain.MeetingJoinGrace)) {
		t.Fatalf("attendee window = %v–%v", opens, closes)
	}
	opens, _ = domain.MeetingJoinWindow(m, member(policyCohost, domain.MeetingRoleCohost, true).build(m))
	if !opens.Equal(m.StartsAt.Add(-domain.MeetingHostJoinLead)) {
		t.Fatalf("cohost opens at %v", opens)
	}
}

// A meeting call is a resource call; a direct call is not.
func TestMeetingCallTargetIsAResource(t *testing.T) {
	if !domain.CallTargetMeeting.Valid() || !domain.CallTargetMeeting.Resource() || domain.CallTargetUser.Resource() {
		t.Fatal("meeting must be a valid resource target and user must not be a resource")
	}
	if !(domain.Call{TargetType: domain.CallTargetMeeting}).IsResource() || domain.CallTargetType("room").Valid() {
		t.Fatal("unexpected target classification")
	}
}
