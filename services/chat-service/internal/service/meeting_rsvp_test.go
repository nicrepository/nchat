package service

import (
	"context"
	"errors"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func (s *msStore) SetMeetingRSVP(_ context.Context, scope storage.MeetingScope, rsvp domain.MeetingRSVP) (storage.MeetingRSVPChange, error) {
	s.participantCalls++
	s.scope = scope
	if s.err != nil {
		return storage.MeetingRSVPChange{}, s.err
	}
	return storage.MeetingRSVPChange{
		Participant: domain.MeetingParticipant{UserID: scope.ActorID, Role: domain.MeetingRoleAttendee, RSVP: rsvp},
		Changed:     !s.rsvpUnchanged,
	}, nil
}

// Issue #1059: an answer that changed is announced after the write, through the
// meeting's conversation, so every reader converges.
func TestMeetingRSVPAnnouncesAChange(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{conversation: m.Conversation}
	svc, publisher := publishingService(store)
	p, err := svc.SetMeetingRSVP(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}, domain.MeetingRSVPDeclined)
	if err != nil || p.RSVP != domain.MeetingRSVPDeclined {
		t.Fatalf("rsvp = %+v, %v", p, err)
	}
	wantAnnouncement(t, publisher, m.ID)
}

// The same answer again is a no-op for every reader: nobody is told.
func TestMeetingRepeatedRSVPIsNotAnnounced(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{conversation: m.Conversation, rsvpUnchanged: true}
	svc, publisher := publishingService(store)
	if _, err := svc.SetMeetingRSVP(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}, domain.MeetingRSVPAccepted); err != nil {
		t.Fatal(err)
	}
	if len(publisher.published) != 0 || store.routeLookups != 0 {
		t.Fatalf("a repeated answer was announced: %+v", publisher.published)
	}
}

// Only the three answers are accepted; pending is where an invitation starts.
// A refused answer reaches neither the store nor the bus.
func TestMeetingRSVPRefusesWhatIsNotAnAnswer(t *testing.T) {
	for _, rsvp := range []domain.MeetingRSVP{domain.MeetingRSVPPending, "", "maybe"} {
		store := &msStore{}
		svc, publisher := publishingService(store)
		_, err := svc.SetMeetingRSVP(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: msOther}, rsvp)
		if !errors.Is(err, domain.ErrInvalidInput) || store.participantCalls != 0 || len(publisher.published) != 0 {
			t.Fatalf("%q = %v, calls %d", rsvp, err, store.participantCalls)
		}
	}
}

// A refused write is not announced.
func TestMeetingRSVPFailureIsNotAnnounced(t *testing.T) {
	store := &msStore{err: domain.ErrForbidden}
	svc, publisher := publishingService(store)
	_, err := svc.SetMeetingRSVP(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: msOther}, domain.MeetingRSVPAccepted)
	if !errors.Is(err, domain.ErrForbidden) || len(publisher.published) != 0 {
		t.Fatalf("refused = %v, published %+v", err, publisher.published)
	}
}
