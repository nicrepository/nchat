package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1060: the meeting call target exists only once its rollout gate is
// open. Closed, it is refused before storage like any target this server does
// not offer.
func TestCallServiceRefusesMeetingCallsWhileClosed(t *testing.T) {
	store := &fakeCallStore{}
	svc := NewCallService(store, 30*time.Second, nil, &fakeCallPublisher{})
	ctx := context.Background()

	_, _, err := svc.Start(ctx, StartCallInput{WorkspaceID: serviceCallWorkspace, RequestID: serviceCallRequest,
		CallerID: serviceCallCaller, TargetType: domain.CallTargetMeeting, TargetID: serviceCallTarget, Type: domain.CallTypeAudio})
	if !errors.Is(err, domain.ErrInvalidInput) || store.resourceInput.TargetType != "" {
		t.Fatalf("closed start = %v, store saw %+v", err, store.resourceInput)
	}
	_, _, err = svc.Join(ctx, JoinCallInput{WorkspaceID: serviceCallWorkspace, ActorID: serviceCallCaller,
		CallID: serviceCallRequest, TargetType: domain.CallTargetMeeting, TargetID: serviceCallTarget})
	if !errors.Is(err, domain.ErrInvalidInput) || store.joinInput.TargetType != "" {
		t.Fatalf("closed join = %v", err)
	}
	if _, _, _, err := svc.ResourceSync(ctx, serviceCallWorkspace, serviceCallCaller, domain.CallTargetMeeting, serviceCallTarget); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("closed sync = %v", err)
	}
}

// Open, a meeting is a resource target like a channel: the store decides the
// meeting's rules and the admission's answer reaches the caller verbatim.
func TestCallServiceAdmitsMeetingCallsWhenOpen(t *testing.T) {
	call := serviceCall(domain.CallStatusActive, 1)
	call.CalleeID, call.TargetType, call.TargetID = "", domain.CallTargetMeeting, serviceCallTarget
	store := &fakeCallStore{call: call, createCreated: true, participationID: serviceParticipation}
	svc := NewCallService(store, 30*time.Second, nil, &fakeCallPublisher{}).WithMeetingCalls(true)
	ctx := context.Background()

	got, participation, err := svc.Start(ctx, StartCallInput{WorkspaceID: serviceCallWorkspace, RequestID: serviceCallRequest,
		CallerID: serviceCallCaller, TargetType: domain.CallTargetMeeting, TargetID: serviceCallTarget, Type: domain.CallTypeAudio})
	if err != nil || got.ID != call.ID || participation != serviceParticipation ||
		store.resourceInput.TargetType != domain.CallTargetMeeting || store.resourceInput.TargetID != serviceCallTarget {
		t.Fatalf("open start = %+v %q %v, store saw %+v", got, participation, err, store.resourceInput)
	}

	store.createErr = domain.ErrMeetingJoinNotOpen
	if _, _, err := svc.Start(ctx, StartCallInput{WorkspaceID: serviceCallWorkspace, RequestID: serviceCallRequest,
		CallerID: serviceCallCaller, TargetType: domain.CallTargetMeeting, TargetID: serviceCallTarget, Type: domain.CallTypeAudio}); !errors.Is(err, domain.ErrMeetingJoinNotOpen) {
		t.Fatalf("closed window = %v", err)
	}

	store.syncResult = storage.ActiveResourceCallResult{Call: call, Found: true, Authorized: true}
	if synced, found, _, err := svc.ResourceSync(ctx, serviceCallWorkspace, serviceCallCaller, domain.CallTargetMeeting, serviceCallTarget); err != nil || !found || synced.ID != call.ID {
		t.Fatalf("open sync = %+v %v %v", synced, found, err)
	}
}

// The join window is told only while meeting calls are open: a client offers
// Entrar by it.
func TestMeetingServiceTellsTheJoinWindowOnlyWhileCallsAreOpen(t *testing.T) {
	window := &storage.MeetingJoinWindow{Opens: time.Now(), Closes: time.Now().Add(time.Hour)}
	store := &msStore{viewJoinWindow: window}
	scope := storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: msOther}

	view, err := NewMeetingService(store).GetMeeting(t.Context(), scope)
	if err != nil || view.JoinWindow != nil {
		t.Fatalf("closed view = %+v, %v", view.JoinWindow, err)
	}
	view, err = NewMeetingService(store).WithMeetingCalls(true).GetMeeting(t.Context(), scope)
	if err != nil || view.JoinWindow != window {
		t.Fatalf("open view = %+v, %v", view.JoinWindow, err)
	}
	store.err = domain.ErrNotFound
	if _, err := NewMeetingService(store).GetMeeting(t.Context(), scope); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("refused read = %v", err)
	}
}
