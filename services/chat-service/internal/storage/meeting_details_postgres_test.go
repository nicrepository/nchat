package storage_test

import (
	"slices"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1058. The details of a meeting read, in the same authorized view, how
// its roster answered, who organizes it and what this reader may do with it.
func TestMeetingViewTellsWhatTheDetailsShowPostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	m := mtCreate(t, ctx, store, mtChannelConversation, domain.MeetingJoinInvitedOnly)
	if _, err := pool.Exec(ctx, `UPDATE auth.users SET full_name = '  Ana Souza ' WHERE id = $1`, mtOrganizer); err != nil {
		t.Fatalf("name organizer: %v", err)
	}
	if _, err := store.SetMeetingRSVP(ctx, mtScope(mtAttendee, m.ID), domain.MeetingRSVPDeclined); err != nil {
		t.Fatalf("attendee rsvp: %v", err)
	}

	organizer, err := store.ViewMeeting(ctx, mtScope(mtOrganizer, m.ID))
	if err != nil {
		t.Fatalf("organizer view: %v", err)
	}
	// The organizer's answer is fixed to accepted; the cohost has not answered.
	if want := (storage.MeetingRSVPSummary{Accepted: 1, Declined: 1, Pending: 1}); organizer.RSVP != want {
		t.Fatalf("rsvp = %+v, want %+v", organizer.RSVP, want)
	}
	if organizer.OrganizerName != "Ana Souza" {
		t.Fatalf("organizer name = %q", organizer.OrganizerName)
	}
	wantOrganizer := []domain.MeetingCapability{domain.MeetingCapabilityUpdate, domain.MeetingCapabilityChangeJoinPolicy,
		domain.MeetingCapabilityCancel, domain.MeetingCapabilityManageParticipants, domain.MeetingCapabilityJoin}
	if !slices.Equal(organizer.Capabilities, wantOrganizer) {
		t.Fatalf("organizer capabilities = %v", organizer.Capabilities)
	}

	attendee, err := store.ViewMeeting(ctx, mtScope(mtAttendee, m.ID))
	if err != nil {
		t.Fatalf("attendee view: %v", err)
	}
	if !slices.Equal(attendee.Capabilities, []domain.MeetingCapability{domain.MeetingCapabilityJoin, domain.MeetingCapabilityRSVP}) {
		t.Fatalf("attendee capabilities = %v", attendee.Capabilities)
	}

	// Once cancelled, nobody is offered anything more.
	mtMove(t, ctx, store, mtScope(mtOrganizer, m.ID), m.Version, domain.MeetingStatusCancelled)
	if organizer, err = store.ViewMeeting(ctx, mtScope(mtOrganizer, m.ID)); err != nil || len(organizer.Capabilities) != 0 {
		t.Fatalf("cancelled view = %v, %v", organizer.Capabilities, err)
	}

	// An organizer whose account is gone keeps the meeting, without a name.
	if _, err := pool.Exec(ctx, `UPDATE auth.users SET deleted_at = now() WHERE id = $1`, mtOrganizer); err != nil {
		t.Fatalf("delete organizer: %v", err)
	}
	if attendee, err = store.ViewMeeting(ctx, mtScope(mtCohost, m.ID)); err != nil || attendee.OrganizerName != "" {
		t.Fatalf("view without organizer = %q, %v", attendee.OrganizerName, err)
	}
}

// The roster names each participant as candidates are named, and keeps a
// participant whose account is gone, unnamed.
func TestMeetingRosterNamesItsParticipantsPostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	store := storage.NewPGXMeetingStore(pool)
	m := mtCreate(t, ctx, store, mtChannelConversation, domain.MeetingJoinInvitedOnly)
	if _, err := pool.Exec(ctx, `UPDATE auth.users SET full_name = 'Carla Cohost' WHERE id = $1`, mtCohost); err != nil {
		t.Fatalf("name cohost: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE auth.users SET deleted_at = now() WHERE id = $1`, mtAttendee); err != nil {
		t.Fatalf("delete attendee: %v", err)
	}

	page, err := store.ListMeetingParticipants(ctx, mtScope(mtOrganizer, m.ID), storage.MeetingPageQuery{})
	if err != nil {
		t.Fatalf("roster: %v", err)
	}
	names := map[string]string{}
	for _, entry := range page.Items {
		names[entry.UserID] = entry.DisplayName
	}
	want := map[string]string{mtOrganizer: "Meeting 1052", mtCohost: "Carla Cohost", mtAttendee: ""}
	if len(names) != len(want) {
		t.Fatalf("roster = %v, want %v", names, want)
	}
	for user, name := range want {
		if names[user] != name {
			t.Fatalf("roster = %v, want %v", names, want)
		}
	}
}
