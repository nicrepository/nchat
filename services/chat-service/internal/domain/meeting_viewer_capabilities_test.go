package domain_test

import (
	"slices"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

const (
	capUpdate     = domain.MeetingCapabilityUpdate
	capJoinPolicy = domain.MeetingCapabilityChangeJoinPolicy
	capCancel     = domain.MeetingCapabilityCancel
	capManage     = domain.MeetingCapabilityManageParticipants
	capJoin       = domain.MeetingCapabilityJoin
	capRSVP       = domain.MeetingCapabilityRSVP
)

// What a reader is told it may do is exactly what the writes would allow it:
// the role from AuthorizeMeeting, the join policy rule from
// AuthorizeMeetingUpdate and the state rules of Update and Transition.
func TestMeetingViewerCapabilitiesFollowTheRole(t *testing.T) {
	organizer := policyActor{meetingOrganizer, meetingWorkspace, domain.WorkspaceRoleMember, domain.MemberStatusActive, domain.MeetingRoleOrganizer, true}
	cases := []struct {
		name  string
		actor policyActor
		want  []domain.MeetingCapability
	}{
		{"organizer", organizer, []domain.MeetingCapability{capUpdate, capJoinPolicy, capCancel, capManage, capJoin}},
		{"cohost", member(policyCohost, domain.MeetingRoleCohost, true), []domain.MeetingCapability{capUpdate, capManage, capJoin, capRSVP}},
		{"attendee", member(policyAttendee, domain.MeetingRoleAttendee, true), []domain.MeetingCapability{capJoin, capRSVP}},
		{"admitted by policy", member(policyMember, "", true), []domain.MeetingCapability{capJoin}},
		{"invisible", member(policyOther, "", false), []domain.MeetingCapability{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := policyMeeting(t, domain.MeetingJoinConversationMembers)
			got := domain.MeetingViewerCapabilities(m, tc.actor.build(m))
			if !slices.Equal(got, tc.want) {
				t.Fatalf("capabilities = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestMeetingViewerCapabilitiesFollowTheStatus(t *testing.T) {
	organizer := policyActor{meetingOrganizer, meetingWorkspace, domain.WorkspaceRoleMember, domain.MemberStatusActive, domain.MeetingRoleOrganizer, true}
	cases := []struct {
		status domain.MeetingStatus
		want   []domain.MeetingCapability
	}{
		// An in-progress meeting is ended, never cancelled.
		{domain.MeetingStatusInProgress, []domain.MeetingCapability{capUpdate, capJoinPolicy, capManage, capJoin}},
		{domain.MeetingStatusEnded, []domain.MeetingCapability{}},
		{domain.MeetingStatusCancelled, []domain.MeetingCapability{}},
	}
	for _, tc := range cases {
		t.Run(string(tc.status), func(t *testing.T) {
			m := policyMeeting(t, domain.MeetingJoinInvitedOnly)
			m.Status = tc.status
			got := domain.MeetingViewerCapabilities(m, organizer.build(m))
			if !slices.Equal(got, tc.want) {
				t.Fatalf("capabilities = %v, want %v", got, tc.want)
			}
		})
	}
}

// The join policy capability holds whatever the current policy is: the
// organizer may change it from each of them, a cohost from none.
func TestMeetingViewerJoinPolicyCapabilityHoldsForEveryPolicy(t *testing.T) {
	organizer := policyActor{meetingOrganizer, meetingWorkspace, domain.WorkspaceRoleMember, domain.MemberStatusActive, domain.MeetingRoleOrganizer, true}
	cohost := member(policyCohost, domain.MeetingRoleCohost, true)
	for _, policy := range []domain.MeetingJoinPolicy{domain.MeetingJoinInvitedOnly, domain.MeetingJoinConversationMembers, domain.MeetingJoinWorkspaceLink} {
		m := policyMeeting(t, policy)
		if !slices.Contains(domain.MeetingViewerCapabilities(m, organizer.build(m)), capJoinPolicy) {
			t.Fatalf("organizer may not change %s", policy)
		}
		if slices.Contains(domain.MeetingViewerCapabilities(m, cohost.build(m)), capJoinPolicy) {
			t.Fatalf("cohost may change %s", policy)
		}
	}
}

// Issue #1059: only accepted, tentative and declined are answers; pending is
// where an invitation starts.
func TestMeetingRSVPAnswers(t *testing.T) {
	for rsvp, want := range map[domain.MeetingRSVP]bool{
		domain.MeetingRSVPAccepted: true, domain.MeetingRSVPTentative: true, domain.MeetingRSVPDeclined: true,
		domain.MeetingRSVPPending: false, "": false, "maybe": false,
	} {
		if got := rsvp.Answer(); got != want {
			t.Fatalf("%q.Answer() = %v, want %v", rsvp, got, want)
		}
	}
}

// A reader learns their own answer, and only from a roster row that is
// consistent with the meeting.
func TestMeetingViewerRSVP(t *testing.T) {
	m := policyMeeting(t, domain.MeetingJoinConversationMembers)
	attendee := member(policyAttendee, domain.MeetingRoleAttendee, true).build(m)
	attendee.Participant.RSVP = domain.MeetingRSVPTentative
	if got := domain.MeetingViewerRSVP(m, attendee); got != domain.MeetingRSVPTentative {
		t.Fatalf("attendee = %q", got)
	}
	if got := domain.MeetingViewerRSVP(m, member(policyMember, "", true).build(m)); got != "" {
		t.Fatalf("reader off the roster = %q", got)
	}
	forged := member(policyAttendee, domain.MeetingRoleOrganizer, true).build(m)
	if got := domain.MeetingViewerRSVP(m, forged); got != "" {
		t.Fatalf("inconsistent organizer row = %q", got)
	}
}
