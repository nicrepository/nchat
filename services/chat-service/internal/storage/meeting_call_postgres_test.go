package storage_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1060: a scheduled meeting's call. Scheduling creates no call; the
// first admission inside the window creates it, every admission and lease
// renewal is decided by the meeting's own rules, and nothing reopens a meeting
// that is over.

// meetingCallsPostgres is meetingsPostgres for suites that open calls: chat.calls
// does not cascade from its workspace, so this suite's calls are removed
// before the fixture is seeded and before it is torn down.
func meetingCallsPostgres(t *testing.T) (*pgxpool.Pool, context.Context) {
	t.Helper()
	pool := newLinkScanTestPool(t)
	removeCalls := func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM chat.calls WHERE workspace_id = ANY($1::uuid[])`,
			[]string{mtWS, mtOtherWS}); err != nil {
			t.Errorf("cleanup meeting calls: %v", err)
		}
	}
	removeCalls()
	meetings, ctx := meetingsPostgres(t)
	t.Cleanup(removeCalls) // runs before meetingsPostgres's own cleanup
	return meetings, ctx
}

// mtMeetingStarting creates, through the meeting store, a meeting organized by
// mtOrganizer in the private channel that starts `in` from now and lasts an
// hour, with a cohost and an attendee on its roster.
func mtMeetingStarting(t *testing.T, ctx context.Context, store *storage.PGXMeetingStore, in time.Duration, policy domain.MeetingJoinPolicy) domain.Meeting {
	t.Helper()
	details := mtDetails(policy)
	details.StartsAt = time.Now().UTC().Add(in)
	details.EndsAt = details.StartsAt.Add(time.Hour)
	m := mtStore(t, ctx, store, mtChannelConversation, details)
	for user, role := range map[string]domain.MeetingRole{mtCohost: domain.MeetingRoleCohost, mtAttendee: domain.MeetingRoleAttendee} {
		if _, err := store.AddMeetingParticipant(ctx, mtScope(mtOrganizer, m.ID), user, role); err != nil {
			t.Fatalf("add %s: %v", role, err)
		}
	}
	return m
}

func mtEnterCall(ctx context.Context, calls *storage.PGXCallStore, actor, meetingID string) (domain.Call, bool, string, string, error) {
	return calls.CreateResourceCall(ctx, storage.CreateResourceCallInput{
		WorkspaceID: mtWS, RequestID: uuid.NewString(), CallerID: actor,
		TargetType: domain.CallTargetMeeting, TargetID: meetingID,
		Type: domain.CallTypeAudio, ExpiresAt: time.Now().UTC().Add(time.Minute),
	})
}

func mtMeetingCallRows(t *testing.T, ctx context.Context, pool *pgxpool.Pool, meetingID string) (calls, leases int) {
	t.Helper()
	if err := pool.QueryRow(ctx, `SELECT count(DISTINCT c.id), count(l.user_id) FROM chat.calls c
 LEFT JOIN chat.call_participant_leases l ON l.call_id = c.id
 WHERE c.target_type = 'meeting' AND c.target_id = $1`, meetingID).Scan(&calls, &leases); err != nil {
		t.Fatalf("count meeting call rows: %v", err)
	}
	return calls, leases
}

func TestMeetingCallIsCreatedOnFirstAdmissionAndSharedPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 5*time.Minute, domain.MeetingJoinInvitedOnly)
	if n, _ := mtMeetingCallRows(t, ctx, pool, m.ID); n != 0 {
		t.Fatalf("scheduling created %d calls", n)
	}

	first, created, participation, event, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	if err != nil || !created || participation == "" || first.Status != domain.CallStatusActive ||
		first.TargetType != domain.CallTargetMeeting || first.TargetID != m.ID {
		t.Fatalf("invited join = %+v created=%v participation=%q err=%v", first, created, participation, err)
	}
	// No conversation message: the conversation's readers are not all invited.
	if event != "" {
		t.Fatalf("a meeting call wrote conversation event %q", event)
	}
	second, created, _, _, err := mtEnterCall(ctx, calls, mtCohost, m.ID)
	if err != nil || created || second.ID != first.ID {
		t.Fatalf("second admission = %+v created=%v err=%v; want the same call", second, created, err)
	}
	if n, leases := mtMeetingCallRows(t, ctx, pool, m.ID); n != 1 || leases != 2 {
		t.Fatalf("calls = %d leases = %d, want one call with two participants", n, leases)
	}

	joined, _, err := calls.JoinResourceCall(ctx, storage.JoinResourceCallInput{
		WorkspaceID: mtWS, CallID: first.ID, ActorID: mtOrganizer,
		TargetType: domain.CallTargetMeeting, TargetID: m.ID, ExpiresAt: time.Now().UTC().Add(time.Minute),
	})
	if err != nil || joined.ID != first.ID {
		t.Fatalf("organizer join = %+v, %v", joined, err)
	}
	if current, err := calls.CurrentCallForUser(ctx, mtWS, mtAttendee, first.ID); err != nil || current.ID != first.ID {
		t.Fatalf("participant sync = %+v, %v", current, err)
	}
}

// Nobody the meeting is hidden from gets in or learns anything, whatever the
// time; another workspace's member neither.
func TestMeetingCallRefusesWhoMayNotSeeTheMeetingPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	for _, actor := range []string{mtMember, mtGuest, mtForeign, mtNobody} {
		_, _, _, _, err := mtEnterCall(ctx, calls, actor, m.ID)
		if !errors.Is(err, domain.ErrForbidden) {
			t.Fatalf("%s entered: %v", actor, err)
		}
		sync, err := calls.ActiveResourceCall(ctx, mtWS, actor, domain.CallTargetMeeting, m.ID)
		if err != nil || sync.Authorized || sync.Found {
			t.Fatalf("%s observed the meeting call: %+v, %v", actor, sync, err)
		}
	}
	if n, _ := mtMeetingCallRows(t, ctx, pool, m.ID); n != 0 {
		t.Fatalf("refused admissions created %d calls", n)
	}

	call, _, _, _, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	if err != nil {
		t.Fatalf("attendee: %v", err)
	}
	if _, err := calls.CurrentCallForUser(ctx, mtWS, mtMember, call.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("outsider synced the call by id: %v", err)
	}
	sync, err := calls.ActiveResourceCall(ctx, mtWS, mtCohost, domain.CallTargetMeeting, m.ID)
	if err != nil || !sync.Authorized || !sync.Found || sync.Call.ID != call.ID || sync.ObservedAt.IsZero() {
		t.Fatalf("cohost sync = %+v, %v", sync, err)
	}
}

// The window: an attendee waits until fifteen minutes before the start, the
// organizer may open the room an hour before; a closed window writes nothing.
func TestMeetingCallWindowPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 30*time.Minute, domain.MeetingJoinInvitedOnly)

	_, _, _, _, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	mtWant(t, "attendee half an hour early", err, domain.ErrMeetingJoinNotOpen)
	if n, _ := mtMeetingCallRows(t, ctx, pool, m.ID); n != 0 {
		t.Fatalf("a closed window created %d calls", n)
	}
	if _, _, _, _, err := mtEnterCall(ctx, calls, mtOrganizer, m.ID); err != nil {
		t.Fatalf("organizer opening the room early: %v", err)
	}

	over := mtMeetingStarting(t, ctx, meetings, -2*time.Hour, domain.MeetingJoinInvitedOnly)
	_, _, _, _, err = mtEnterCall(ctx, calls, mtOrganizer, over.ID)
	mtWant(t, "after the grace", err, domain.ErrMeetingJoinNotOpen)
}

// A meeting that is over is never reopened, and a cancellation ends the stay
// of whoever is still in its call at their next renewal.
func TestMeetingCallOverMeetingsPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)

	cancelled := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	mtMove(t, ctx, meetings, mtScope(mtOrganizer, cancelled.ID), cancelled.Version, domain.MeetingStatusCancelled)
	_, _, _, _, err := mtEnterCall(ctx, calls, mtAttendee, cancelled.ID)
	mtWant(t, "cancelled meeting", err, domain.ErrMeetingInvalidState)

	ended := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	started := mtMove(t, ctx, meetings, mtScope(mtOrganizer, ended.ID), ended.Version, domain.MeetingStatusInProgress)
	mtMove(t, ctx, meetings, mtScope(mtOrganizer, ended.ID), started.Version, domain.MeetingStatusEnded)
	_, _, _, _, err = mtEnterCall(ctx, calls, mtAttendee, ended.ID)
	mtWant(t, "ended meeting", err, domain.ErrMeetingInvalidState)
	for _, id := range []string{cancelled.ID, ended.ID} {
		if n, _ := mtMeetingCallRows(t, ctx, pool, id); n != 0 {
			t.Fatalf("a meeting that is over got %d calls", n)
		}
	}

	live := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	call, _, participation, _, err := mtEnterCall(ctx, calls, mtAttendee, live.ID)
	if err != nil {
		t.Fatalf("enter live meeting: %v", err)
	}
	renew := storage.RenewCallPresenceInput{WorkspaceID: mtWS, CallID: call.ID, ActorID: mtAttendee,
		ParticipationID: participation, ExpiresAt: time.Now().UTC().Add(time.Minute)}
	if err := calls.RenewCallPresence(ctx, renew); err != nil {
		t.Fatalf("renew in a live meeting: %v", err)
	}
	mtMove(t, ctx, meetings, mtScope(mtOrganizer, live.ID), live.Version, domain.MeetingStatusCancelled)
	if err := calls.RenewCallPresence(ctx, renew); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("renewal after cancellation = %v, want ErrNotFound", err)
	}
}

// Being removed from the roster ends a participant's stay the same way.
func TestMeetingCallRevocationEndsTheStayPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	call, _, participation, _, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	if err != nil {
		t.Fatalf("enter: %v", err)
	}
	if err := meetings.RemoveMeetingParticipant(ctx, mtScope(mtOrganizer, m.ID), mtAttendee); err != nil {
		t.Fatalf("remove attendee: %v", err)
	}
	err = calls.RenewCallPresence(ctx, storage.RenewCallPresenceInput{WorkspaceID: mtWS, CallID: call.ID,
		ActorID: mtAttendee, ParticipationID: participation, ExpiresAt: time.Now().UTC().Add(time.Minute)})
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("renewal after removal = %v, want ErrNotFound", err)
	}
}

// Nobody ends a meeting's call for everyone: it ends when the last one leaves,
// or when every lease lapses.
func TestMeetingCallEndsOnlyWithItsLastParticipantPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	call, _, attendeeParticipation, _, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	if err != nil {
		t.Fatalf("enter: %v", err)
	}
	_, _, cohostParticipation, _, err := mtEnterCall(ctx, calls, mtCohost, m.ID)
	if err != nil {
		t.Fatalf("cohost enter: %v", err)
	}
	_, err = calls.TransitionCall(ctx, storage.TransitionCallInput{WorkspaceID: mtWS, CallID: call.ID, ActorID: mtAttendee, Action: storage.CallActionEnd})
	mtWant(t, "starter ending the meeting call for everyone", err, domain.ErrNotFound)

	left, err := calls.LeaveResourceCall(ctx, storage.LeaveResourceCallInput{WorkspaceID: mtWS, CallID: call.ID, ActorID: mtAttendee, ParticipationID: attendeeParticipation})
	if err != nil || !left.Released || left.Call.Status != domain.CallStatusActive {
		t.Fatalf("first leave = %+v, %v; the call must go on", left, err)
	}
	left, err = calls.LeaveResourceCall(ctx, storage.LeaveResourceCallInput{WorkspaceID: mtWS, CallID: call.ID, ActorID: mtCohost, ParticipationID: cohostParticipation})
	if err != nil || !left.Released || left.Call.Status != domain.CallStatusEnded || left.EventMessageID != "" {
		t.Fatalf("last leave = %+v, %v; want ended without a conversation event", left, err)
	}

	// A call whose every lease lapsed is swept like a channel's.
	lapsed, _, _, _, err := mtEnterCall(ctx, calls, mtAttendee, m.ID)
	if err != nil {
		t.Fatalf("enter again: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE chat.call_participant_leases SET expires_at = now() - interval '1 second' WHERE call_id = $1`, lapsed.ID); err != nil {
		t.Fatalf("lapse leases: %v", err)
	}
	expired, err := calls.ExpireDueCalls(ctx, 100)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	for _, c := range expired {
		if c.ID == lapsed.ID && c.Status == domain.CallStatusEnded {
			return
		}
	}
	t.Fatalf("the lapsed meeting call was not swept: %+v", expired)
}

// The first two people entering at the same instant open one call between
// them, never two: admissions into one target serialize.
func TestMeetingCallSimultaneousFirstAdmissionsOpenOneCallPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings, calls := storage.NewPGXMeetingStore(pool), storage.NewPGXCallStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, 0, domain.MeetingJoinInvitedOnly)
	actors := []string{mtOrganizer, mtCohost, mtAttendee}
	ids := make([]string, len(actors))
	errs := make([]error, len(actors))
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, actor := range actors {
		wg.Go(func() {
			<-start
			var call domain.Call
			call, _, _, _, errs[i] = mtEnterCall(ctx, calls, actor, m.ID)
			ids[i] = call.ID
		})
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil || ids[i] != ids[0] {
			t.Fatalf("admission %d = %q, %v; want every admission in call %q", i, ids[i], err, ids[0])
		}
	}
	if n, leases := mtMeetingCallRows(t, ctx, pool, m.ID); n != 1 || leases != len(actors) {
		t.Fatalf("calls = %d leases = %d, want one call with %d participants", n, leases, len(actors))
	}
}

// The read tells each reader their own window: an hour before the start for a
// host, fifteen minutes for everyone else, thirty minutes past the end for
// all; nothing for someone who may not join.
func TestMeetingViewTellsEachReaderTheirJoinWindowPostgreSQL(t *testing.T) {
	pool, ctx := meetingCallsPostgres(t)
	meetings := storage.NewPGXMeetingStore(pool)
	m := mtMeetingStarting(t, ctx, meetings, time.Hour, domain.MeetingJoinInvitedOnly)
	for actor, lead := range map[string]time.Duration{mtCohost: domain.MeetingHostJoinLead, mtAttendee: domain.MeetingJoinLead} {
		view, err := meetings.ViewMeeting(ctx, mtScope(actor, m.ID))
		if err != nil || view.JoinWindow == nil || !view.JoinWindow.Opens.Equal(m.StartsAt.Add(-lead)) ||
			!view.JoinWindow.Closes.Equal(m.EndsAt.Add(domain.MeetingJoinGrace)) {
			t.Fatalf("%s window = %+v, %v", actor, view.JoinWindow, err)
		}
	}
	mtMove(t, ctx, meetings, mtScope(mtOrganizer, m.ID), m.Version, domain.MeetingStatusCancelled)
	if view, err := meetings.ViewMeeting(ctx, mtScope(mtAttendee, m.ID)); err != nil || view.JoinWindow != nil {
		t.Fatalf("cancelled meeting window = %+v, %v", view.JoinWindow, err)
	}
}
