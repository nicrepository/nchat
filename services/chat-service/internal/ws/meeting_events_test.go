package ws

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// Issue #1056. meeting.updated is a route-only invalidation hint: these tests
// pin who receives it, that it crosses replicas, and that nothing but the
// meeting id travels.

const (
	testMeetingID      = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"
	meetingOtherTarget = "77777777-7777-4777-8777-777777777778"
)

func remoteMeetingEvt() Event {
	evt := remoteEvt(testEventID2)
	evt.Type = EventTypeMeetingUpdated
	evt.MessageID = ""
	evt.MeetingID = testMeetingID
	return evt
}

func decodeMeetingEnvelope(t *testing.T, raw []byte) map[string]json.RawMessage {
	t.Helper()
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(raw, &envelope); err != nil {
		t.Fatal(err)
	}
	return envelope
}

// assertMeetingEnvelope checks the route and that no meeting state is on the wire.
func assertMeetingEnvelope(t *testing.T, raw []byte) {
	t.Helper()
	evt, err := decodeEvent(raw)
	if err != nil {
		t.Fatal(err)
	}
	if evt.Type != EventTypeMeetingUpdated || evt.MeetingID != testMeetingID {
		t.Fatalf("event = %s/%q", evt.Type, evt.MeetingID)
	}
	if evt.TargetType != TargetTypeChannel || evt.TargetID != testChannelID || evt.WorkspaceID != testWorkspaceID {
		t.Fatalf("routed to %s/%s/%s", evt.WorkspaceID, evt.TargetType, evt.TargetID)
	}
	envelope := decodeMeetingEnvelope(t, raw)
	for _, forbidden := range []string{
		"title", "description", "starts_at", "ends_at", "status", "version",
		"participants", "organizer_user_id", "actor_user_id", "payload", "message_id",
	} {
		if _, present := envelope[forbidden]; present {
			t.Fatalf("meeting.updated exposes %q: %s", forbidden, string(raw))
		}
	}
}

func TestHub_MeetingUpdatedReachesOnlyTheConversation(t *testing.T) {
	auth := &fakeAuthorizer{}
	auth.setAccess("member", testWorkspaceID, TargetTypeChannel, testChannelID, true)
	auth.setAccess("elsewhere", testWorkspaceID, TargetTypeChannel, meetingOtherTarget, true)
	hub := NewHub(auth, newTestLogger(), NopBus{}, "test-meeting-delivery")
	t.Cleanup(hub.Shutdown)
	member := newClient("client-member", "member", testWorkspaceID, &fakeSender{})
	elsewhere := newClient("client-elsewhere", "elsewhere", testWorkspaceID, &fakeSender{})
	registerInRunningHub(t, hub, member)
	registerInRunningHub(t, hub, elsewhere)
	if err := hub.Subscribe(context.Background(), member, TargetTypeChannel, testChannelID); err != nil {
		t.Fatal(err)
	}
	if err := hub.Subscribe(context.Background(), elsewhere, TargetTypeChannel, meetingOtherTarget); err != nil {
		t.Fatal(err)
	}

	hub.PublishMeetingUpdated(context.Background(), testWorkspaceID, TargetTypeChannel, testChannelID, testMeetingID)

	select {
	case raw := <-member.outbox:
		assertMeetingEnvelope(t, raw)
	case <-time.After(time.Second):
		t.Fatal("the conversation subscriber did not receive meeting.updated")
	}
	select {
	case raw := <-elsewhere.outbox:
		t.Fatalf("another conversation received meeting.updated: %s", string(raw))
	case <-time.After(50 * time.Millisecond):
	}
}

// An unauthorized viewer never holds the subscription, so the fan-out reaches
// nobody on its behalf.
func TestHub_MeetingUpdatedSkipsUnauthorizedViewer(t *testing.T) {
	auth := &fakeAuthorizer{}
	auth.setAccess("member", testWorkspaceID, TargetTypeChannel, testChannelID, true)
	auth.setAccess("outsider", testWorkspaceID, TargetTypeChannel, testChannelID, false)
	hub := NewHub(auth, newTestLogger(), NopBus{}, "test-meeting-auth")
	t.Cleanup(hub.Shutdown)
	member := newClient("client-member", "member", testWorkspaceID, &fakeSender{})
	outsider := newClient("client-outsider", "outsider", testWorkspaceID, &fakeSender{})
	registerInRunningHub(t, hub, member)
	registerInRunningHub(t, hub, outsider)
	if err := hub.Subscribe(context.Background(), member, TargetTypeChannel, testChannelID); err != nil {
		t.Fatal(err)
	}
	_ = hub.Subscribe(context.Background(), outsider, TargetTypeChannel, testChannelID)

	hub.PublishMeetingUpdated(context.Background(), testWorkspaceID, TargetTypeChannel, testChannelID, testMeetingID)

	select {
	case <-member.outbox:
	case <-time.After(time.Second):
		t.Fatal("the authorized member received nothing")
	}
	select {
	case raw := <-outsider.outbox:
		t.Fatalf("an unauthorized viewer received meeting.updated: %s", string(raw))
	case <-time.After(50 * time.Millisecond):
	}
}

func TestHub_MeetingUpdatedRefusesAnIncompleteRoute(t *testing.T) {
	bus := &fakeBus{}
	hub := newTestHub(availableTestAuthorizer{})
	hub.bus = bus
	hub.bcast = make(chan broadcastReq, 4)
	hub.quit = make(chan struct{})

	for _, c := range []struct {
		workspace, target, meeting string
		kind                       TargetType
	}{
		{"", testChannelID, testMeetingID, TargetTypeChannel},
		{testWorkspaceID, "", testMeetingID, TargetTypeChannel},
		{testWorkspaceID, testChannelID, "", TargetTypeChannel},
		{testWorkspaceID, testChannelID, testMeetingID, TargetTypeUser},
	} {
		hub.PublishMeetingUpdated(context.Background(), c.workspace, c.kind, c.target, c.meeting)
	}
	if len(hub.bcast) != 0 || bus.publishCount() != 0 {
		t.Fatalf("an incomplete route was published: local=%d bus=%d", len(hub.bcast), bus.publishCount())
	}
}

// Two replicas: the write lands on A, the reader is connected to B.
func TestMeetingUpdatedCrossesReplicas(t *testing.T) {
	auth := &recordingAuthorizer{allowed: true}
	hubA, hubB, bus := twoHubsWithAuthorizer(t, auth)
	hubA.bcast = make(chan broadcastReq, 4)
	hubA.quit = make(chan struct{})
	startHubLoop(t, hubB)
	reader := registerForTest(hubB, "c-remote", "reader", testWorkspaceID)
	subscribeForTest(hubB, reader, TargetTypeChannel, testChannelID)

	hubA.PublishMeetingUpdated(context.Background(), testWorkspaceID, TargetTypeChannel, testChannelID, testMeetingID)
	published, ok := bus.lastPublished()
	if !ok || published.SourceInstanceID != hubA.presenceInstanceID {
		t.Fatalf("meeting.updated never reached the bus: %+v", published)
	}
	deliverPublished(bus)
	if queued := deliverRemoteBroadcast(t, hubB); queued != 1 {
		t.Fatalf("%d remote broadcast(s) queued, want 1", queued)
	}
	messages := drain(reader)
	if len(messages) != 1 {
		t.Fatalf("remote reader got %d message(s), want 1", len(messages))
	}
	assertMeetingEnvelope(t, messages[0])
	calls := auth.recorded()
	if len(calls) != 1 || calls[0].userID != "reader" || calls[0].targetID != testChannelID {
		t.Fatalf("remote fan-out did not re-authorize the reader: %+v", calls)
	}
}

// Duplicates are delivered as duplicates; the client coalesces refetches. What
// matters here is that neither copy is mutated into something else.
func TestRemoteMeetingUpdatedDuplicateIsHarmless(t *testing.T) {
	_, hubB, bus := twoHubs(t)
	startHubLoop(t, hubB)
	reader := registerForTest(hubB, "c-remote", "reader", testWorkspaceID)
	subscribeForTest(hubB, reader, TargetTypeChannel, testChannelID)

	bus.inject(remoteMeetingEvt())
	bus.inject(remoteMeetingEvt())
	deliverRemoteBroadcast(t, hubB)
	messages := drain(reader)
	if len(messages) != 2 {
		t.Fatalf("got %d message(s), want 2", len(messages))
	}
	for _, raw := range messages {
		assertMeetingEnvelope(t, raw)
	}
}

func TestRemoteMeetingUpdatedIsDroppedWhenAuthorizationFails(t *testing.T) {
	auth := &recordingAuthorizer{err: errors.New("pool exhausted")}
	_, hubB, bus := twoHubsWithAuthorizer(t, auth)
	startHubLoop(t, hubB)
	reader := registerForTest(hubB, "c-remote", "reader", testWorkspaceID)
	subscribeForTest(hubB, reader, TargetTypeChannel, testChannelID)

	bus.inject(remoteMeetingEvt())
	deliverRemoteBroadcast(t, hubB)
	if messages := drain(reader); len(messages) != 0 {
		t.Fatalf("delivered without proven access: %d message(s)", len(messages))
	}
}

func TestCanonicalizeRemoteMeetingUpdated(t *testing.T) {
	evt := remoteMeetingEvt()
	evt.WorkspaceID = strings.ToUpper(testWorkspaceID)
	evt.MeetingID = strings.ToUpper(testMeetingID)
	evt.Pin = &PinEventPayload{}
	evt.Members = &MembersAddedPayload{}

	canonical, ok := canonicalizeRemoteEvent(evt)
	if !ok {
		t.Fatal("a valid remote meeting.updated was rejected")
	}
	if canonical.MeetingID != testMeetingID || canonical.WorkspaceID != testWorkspaceID {
		t.Fatalf("ids not canonicalized: %+v", canonical)
	}
	if canonical.Pin != nil || canonical.Members != nil || canonical.Payload != nil {
		t.Fatalf("foreign blocks survived: %+v", canonical)
	}
}

func TestCanonicalizeRemoteMeetingUpdatedRejectsMalformed(t *testing.T) {
	cases := map[string]func(*Event){
		"missing meeting":  func(e *Event) { e.MeetingID = "" },
		"invalid meeting":  func(e *Event) { e.MeetingID = "not-a-uuid" },
		"user route":       func(e *Event) { e.TargetType = TargetTypeUser },
		"message id":       func(e *Event) { e.MessageID = testMessageID },
		"recipient scoped": func(e *Event) { e.RecipientUserID = testEventIDEcho },
		"future schema":    func(e *Event) { e.SchemaVersion = CurrentEventSchemaVersion + 1 },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			evt := remoteMeetingEvt()
			mutate(&evt)
			if _, ok := canonicalizeRemoteEvent(evt); ok {
				t.Fatalf("accepted %s", name)
			}
		})
	}
}

// A meeting id riding on another event type is relaying state nobody asked for.
func TestCanonicalizeRemoteEventStripsForeignMeetingID(t *testing.T) {
	evt := remoteAcknowledgementEvt()
	evt.MeetingID = testMeetingID
	canonical, ok := canonicalizeRemoteEvent(evt)
	if !ok {
		t.Fatal("valid acknowledgement rejected")
	}
	if canonical.MeetingID != "" {
		t.Fatalf("meeting id survived on %s", canonical.Type)
	}
}

func TestPublishMeetingUpdatedBusFailureKeepsLocalDelivery(t *testing.T) {
	bus := &fakeBus{publishErr: errors.New("valkey down")}
	hub := newTestHub(availableTestAuthorizer{})
	hub.bus = bus
	hub.bcast = make(chan broadcastReq, 4)
	hub.quit = make(chan struct{})

	hub.PublishMeetingUpdated(context.Background(), testWorkspaceID, TargetTypeDM, testChannelID, testMeetingID)

	if len(hub.bcast) != 1 {
		t.Fatalf("local fan-out queued %d, want 1 despite the bus failure", len(hub.bcast))
	}
}

// A cancelled publisher or a hub that is shutting down announces nothing,
// neither locally nor on the bus.
func TestPublishMeetingUpdatedStopsWhenCanceledOrShutdown(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	for name, c := range map[string]struct {
		ctx     context.Context
		stopHub bool
	}{
		"canceled context": {ctx: cancelled},
		"shutdown hub":     {ctx: context.Background(), stopHub: true},
	} {
		t.Run(name, func(t *testing.T) {
			bus := &fakeBus{}
			hub := &Hub{bus: bus, logger: newTestLogger(), instanceID: "instance-A", quit: make(chan struct{})}
			if c.stopHub {
				close(hub.quit)
			}
			hub.PublishMeetingUpdated(c.ctx, testWorkspaceID, TargetTypeChannel, testChannelID, testMeetingID)
			if bus.publishCount() != 0 {
				t.Fatal("meeting.updated reached the bus after cancellation or shutdown")
			}
		})
	}
}
