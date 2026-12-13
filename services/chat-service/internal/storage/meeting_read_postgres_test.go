package storage_test

import (
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// mtSameMeeting compares by value: Conversation is a pointer.
func mtSameMeeting(t *testing.T, operation string, got, want domain.Meeting) {
	t.Helper()
	if got.Conversation == nil || want.Conversation == nil || *got.Conversation != *want.Conversation {
		t.Fatalf("%s: conversation = %+v, want %+v", operation, got.Conversation, want.Conversation)
	}
	got.Conversation, want.Conversation = nil, nil
	if got != want {
		t.Fatalf("%s = %+v\nwant %+v", operation, got, want)
	}
}

// Issue #1056. ViewMeeting is the authorized read a client converges through,
// so it must answer the committed state for exactly the people who may see it,
// and nothing distinguishes a meeting that left a reader's view from one that
// never existed.
func TestMeetingViewConvergesToTheCommittedStatePostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	m := mtCreate(t, ctx, store, mtChannelConversation, domain.MeetingJoinInvitedOnly)

	read, err := store.ViewMeeting(ctx, mtScope(mtAttendee, strings.ToUpper(m.ID)))
	if err != nil {
		t.Fatalf("attendee view: %v", err)
	}
	mtSameMeeting(t, "attendee view", read.Meeting, m)
	// Issue #1057: organizer, cohost and attendee.
	if read.ParticipantCount != 3 {
		t.Fatalf("participant count = %d, want 3", read.ParticipantCount)
	}

	// Unauthorized viewers: a channel outsider, a channel reader not invited to an
	// invited_only meeting, and another workspace's member. All the same 404.
	for _, scope := range []storage.MeetingScope{
		mtScope(mtMember, m.ID),
		mtScope(mtGuest, m.ID),
		{WorkspaceID: mtOtherWS, ActorID: mtForeign, MeetingID: m.ID},
	} {
		_, err := store.ViewMeeting(ctx, scope)
		mtWant(t, "unauthorized view", err, domain.ErrNotFound)
	}

	// A removed participant's refetch converges to "gone", indistinguishable from
	// a meeting that never existed.
	if err := store.RemoveMeetingParticipant(ctx, mtScope(mtOrganizer, m.ID), mtAttendee); err != nil {
		t.Fatalf("remove attendee: %v", err)
	}
	_, err = store.ViewMeeting(ctx, mtScope(mtAttendee, m.ID))
	mtWant(t, "removed participant view", err, domain.ErrNotFound)

	// A committed change is what the next read returns.
	cancelled := mtMove(t, ctx, store, mtScope(mtOrganizer, m.ID), m.Version, domain.MeetingStatusCancelled)
	if read, err = store.ViewMeeting(ctx, mtScope(mtCohost, m.ID)); err != nil {
		t.Fatalf("view after cancel: %v", err)
	}
	mtSameMeeting(t, "view after cancel", read.Meeting, cancelled)
	// The roster change is what the count reads too: the removed attendee is gone.
	if read.ParticipantCount != 2 {
		t.Fatalf("participant count after removal = %d, want 2", read.ParticipantCount)
	}
}

// MeetingConversation only addresses a post-commit hint: it must name the
// meeting's own conversation and refuse to resolve across workspaces.
func TestMeetingRealtimeRoutePostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	attached := mtStore(t, ctx, store, mtChannelConversation, mtDetails(domain.MeetingJoinConversationMembers))
	detached := mtStore(t, ctx, store, nil, mtDetails(domain.MeetingJoinInvitedOnly))

	route, err := store.MeetingConversation(ctx, mtWS, strings.ToUpper(attached.ID))
	if err != nil || route == nil || *route != *mtChannelConversation {
		t.Fatalf("route = %+v, %v", route, err)
	}
	if route, err = store.MeetingConversation(ctx, mtWS, detached.ID); err != nil || route != nil {
		t.Fatalf("a meeting without conversation routed to %+v, %v", route, err)
	}
	_, err = store.MeetingConversation(ctx, mtOtherWS, attached.ID)
	mtWant(t, "cross-workspace route", err, domain.ErrNotFound)
	_, err = store.MeetingConversation(ctx, mtWS, "not-a-uuid")
	mtWant(t, "malformed route", err, domain.ErrInvalidInput)
}
