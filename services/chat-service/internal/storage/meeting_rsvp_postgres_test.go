package storage_test

import (
	"sync"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1059. Answering again with the same answer changes nothing — not the
// row, not when it last changed — and says so; a different answer replaces it
// and moves its instant forward.
func TestMeetingRSVPIsIdempotentPostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	m := mtCreate(t, ctx, store, mtChannelConversation, domain.MeetingJoinInvitedOnly)
	scope := mtScope(mtAttendee, m.ID)

	first, err := store.SetMeetingRSVP(ctx, scope, domain.MeetingRSVPAccepted)
	if err != nil || !first.Changed || first.Participant.RSVP != domain.MeetingRSVPAccepted {
		t.Fatalf("first answer = %+v, %v", first, err)
	}
	before := mtSnapshot(t, ctx, pool, m.ID)
	again, err := store.SetMeetingRSVP(ctx, scope, domain.MeetingRSVPAccepted)
	if err != nil || again.Changed || again.Participant != first.Participant {
		t.Fatalf("repeated answer = %+v, %v; want %+v unchanged", again, err, first.Participant)
	}
	if after := mtSnapshot(t, ctx, pool, m.ID); after != before {
		t.Fatal("a repeated answer wrote to the meeting")
	}

	changed, err := store.SetMeetingRSVP(ctx, scope, domain.MeetingRSVPDeclined)
	if err != nil || !changed.Changed || changed.Participant.RSVP != domain.MeetingRSVPDeclined ||
		changed.Participant.UpdatedAt.Before(first.Participant.UpdatedAt) {
		t.Fatalf("accepted→declined = %+v, %v", changed, err)
	}
	view, err := store.ViewMeeting(ctx, mtScope(mtOrganizer, m.ID))
	if want := (storage.MeetingRSVPSummary{Accepted: 1, Declined: 1, Pending: 1}); err != nil || view.RSVP != want {
		t.Fatalf("summary = %+v, %v; want %+v", view.RSVP, err, want)
	}
	// Each reader reads their own answer; the organizer's is accepted.
	if view.ViewerRSVP != domain.MeetingRSVPAccepted {
		t.Fatalf("organizer's own answer = %q", view.ViewerRSVP)
	}
	mine, err := store.ViewMeeting(ctx, scope)
	if err != nil || mine.ViewerRSVP != domain.MeetingRSVPDeclined {
		t.Fatalf("attendee's own answer = %q, %v", mine.ViewerRSVP, err)
	}
	if view.Meeting.Version != m.Version {
		t.Fatalf("an answer moved the meeting's version to %d", view.Meeting.Version)
	}
}

// Answers racing each other — the same person from two tabs, and two people —
// serialize on the participant rows: every answer ends as one of the ones sent,
// and the summary counts each participant exactly once.
func TestMeetingRSVPConcurrentAnswersPostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	m := mtCreate(t, ctx, store, mtChannelConversation, domain.MeetingJoinInvitedOnly)
	answers := []domain.MeetingRSVP{domain.MeetingRSVPAccepted, domain.MeetingRSVPTentative, domain.MeetingRSVPDeclined}

	var wg sync.WaitGroup
	errs := make(chan error, 2*4*len(answers))
	for _, user := range []string{mtAttendee, mtCohost} {
		for range 4 {
			for _, answer := range answers {
				wg.Go(func() {
					_, err := store.SetMeetingRSVP(ctx, mtScope(user, m.ID), answer)
					errs <- err
				})
			}
		}
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent answer: %v", err)
		}
	}

	view, err := store.ViewMeeting(ctx, mtScope(mtOrganizer, m.ID))
	if err != nil {
		t.Fatalf("view: %v", err)
	}
	s := view.RSVP
	if s.Accepted+s.Tentative+s.Declined+s.Pending != view.ParticipantCount || view.ParticipantCount != 3 || s.Pending != 0 {
		t.Fatalf("summary %+v does not count 3 answered participants once", s)
	}
}
