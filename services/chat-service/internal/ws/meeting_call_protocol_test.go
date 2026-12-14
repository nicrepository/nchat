package ws

import (
	"context"
	"encoding/json"
	"sync"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// recordingBus counts what a hub hands to the cross-pod bus.
type recordingBus struct {
	NopBus
	mu        sync.Mutex
	published []Event
}

func (b *recordingBus) Publish(_ context.Context, evt Event) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.published = append(b.published, evt)
	return nil
}

func meetingCallFixture() domain.Call {
	call := callProtocolCall(domain.CallStatusActive, 1)
	call.CalleeID, call.TargetType, call.TargetID = "", domain.CallTargetMeeting, callTestCallee
	return call
}

// Issue #1060: call.start, call.resource.sync and call.join accept a meeting as
// their target and hand it to the call service, which decides whether this
// server offers it.
func TestMeetingIsAResourceCallTarget(t *testing.T) {
	handler := &fakeCallHandler{call: meetingCallFixture(), participationID: callTestParticipation, found: true}
	hub := NewHub(&fakeAuthorizer{}, newTestLogger(), NopBus{}, "meeting-call-target",
		WithCallHandler(handler), WithCallLimiter(allowCallLimiter{allowed: true}, 10, 60))
	t.Cleanup(hub.Shutdown)
	client := newClient("meeting-client", callTestCaller, callTestWorkspace, &fakeSender{})
	if !hub.Register(client) {
		t.Fatal("register client")
	}

	err := hub.handleClientMessage(context.Background(), client, ClientMessage{
		Type: ClientMessageTypeCallStart, RequestID: callTestRequest,
		TargetType: TargetTypeMeeting, TargetID: callTestCallee, CallType: domain.CallTypeAudio,
	})
	if err != nil || handler.started.TargetType != TargetTypeMeeting || handler.started.TargetID != callTestCallee {
		t.Fatalf("start = %v, handler saw %+v", err, handler.started)
	}
	var admitted callAdmittedResponse
	if err := json.Unmarshal(<-client.outbox, &admitted); err != nil || admitted.Type != "call.admitted" ||
		admitted.ResponseTo != callTestRequest || admitted.ParticipationID != callTestParticipation {
		t.Fatalf("admitted = %+v, %v", admitted, err)
	}

	err = hub.handleClientMessage(context.Background(), client, ClientMessage{
		Type: ClientMessageTypeCallJoin, RequestID: callTestRequest, CallID: callTestID,
		TargetType: TargetTypeMeeting, TargetID: callTestCallee,
	})
	if err != nil || handler.joinTargetType != TargetTypeMeeting {
		t.Fatalf("join = %v, handler saw %q", err, handler.joinTargetType)
	}
}

// A meeting's call is never broadcast: its conversation's readers are not
// necessarily invited, and nobody subscribes to a meeting.
func TestPublishCallNeverBroadcastsAMeetingCall(t *testing.T) {
	bus := &recordingBus{}
	hub := NewHub(&fakeAuthorizer{}, newTestLogger(), bus, "meeting-call-publish")
	t.Cleanup(hub.Shutdown)
	caller := newClient("meeting-caller", callTestCaller, callTestWorkspace, &fakeSender{})
	if !hub.Register(caller) {
		t.Fatal("register caller")
	}

	hub.PublishCall(context.Background(), meetingCallFixture())

	bus.mu.Lock()
	defer bus.mu.Unlock()
	if len(bus.published) != 0 || len(caller.outbox) != 0 {
		t.Fatalf("meeting call broadcast: bus %d, caller outbox %d", len(bus.published), len(caller.outbox))
	}
}

// Outside its window a meeting answers call_not_open, not the generic invalid
// state: the client can say when it opens.
func TestMeetingCallOutsideItsWindowHasItsOwnErrorCode(t *testing.T) {
	client := newClient("window-client", callTestCaller, callTestWorkspace, &fakeSender{})
	cases := map[error]string{
		domain.ErrMeetingJoinNotOpen:  "call_not_open",
		domain.ErrMeetingInvalidState: "call_invalid_state",
	}
	for err, code := range cases {
		if !handleCallClientError(client, ClientMessageTypeCallStart, "", callTestRequest, err) {
			t.Fatalf("%v not handled", err)
		}
		var response clientErrorResponse
		if decodeErr := json.Unmarshal(<-client.outbox, &response); decodeErr != nil || response.Code != code {
			t.Fatalf("%v = %+v (%v), want %s", err, response, decodeErr, code)
		}
	}
}
