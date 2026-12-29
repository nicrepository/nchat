package ws

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	rcMessage = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	// rcSeq does not survive a JavaScript number.
	rcSeq = int64(9007199254740993)
)

func readCursorAt(epoch int64) ReadCursorPayload {
	messageID, seq := rcMessage, rcSeq
	return ReadCursorPayload{
		UnreadEpoch: epoch,
		ReadThrough: &ReadThroughPayload{
			CreatedAt: time.Date(2026, 7, 15, 10, 3, 0, 123456000, time.UTC), MessageID: &messageID, MessageSeq: &seq,
		},
		ReadSeq: &seq,
	}
}

// oneEvent is the single event queued for a client.
func oneEvent(t *testing.T, c *Client) (Event, string) {
	t.Helper()
	frames := drain(c)
	if len(frames) != 1 {
		t.Fatalf("session got %d message(s), want 1", len(frames))
	}
	var evt Event
	if err := json.Unmarshal(frames[0], &evt); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return evt, string(frames[0])
}

func TestReadCursorUpdatedReachesOnlyTheReadersSessionsOnEveryInstance(t *testing.T) {
	hubA, hubB, bus := twoHubs(t)
	own := []*Client{
		registerForTest(hubA, "a-1", caRecipient, caWorkspace),
		registerForTest(hubA, "a-2", caRecipient, caWorkspace),
		registerForTest(hubB, "b-1", caRecipient, caWorkspace),
	}
	others := []*Client{
		registerForTest(hubA, "a-other", caOther, caWorkspace),
		registerForTest(hubB, "b-other", caOther, caWorkspace),
		registerForTest(hubA, "a-foreign", caRecipient, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"),
		registerForTest(hubB, "b-foreign", caRecipient, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"),
	}
	// Being subscribed to the conversation does not make it their event.
	subscribeForTest(hubA, others[0], TargetTypeChannel, caChannel)
	subscribeForTest(hubB, others[1], TargetTypeChannel, caChannel)

	hubA.PublishReadCursorUpdated(context.Background(), caWorkspace, TargetTypeChannel, caChannel, caRecipient, readCursorAt(3))
	deliverPublished(bus)

	for _, session := range own {
		evt, frame := oneEvent(t, session)
		if evt.Type != EventTypeReadCursorUpdated || evt.TargetType != TargetTypeChannel || evt.TargetID != caChannel ||
			*evt.ReadCursor.ReadSeq != rcSeq || *evt.ReadCursor.ReadThrough.MessageSeq != rcSeq {
			t.Fatalf("got %s", frame)
		}
		want := `"read_cursor":{"unread_epoch":3,"read_through":{"created_at":"2026-07-15T10:03:00.123456Z",` +
			`"message_id":"` + rcMessage + `","message_seq":"9007199254740993"},"read_seq":"9007199254740993"}`
		if !strings.Contains(frame, want) {
			t.Fatalf("frame = %s\nwant it to carry %s", frame, want)
		}
	}
	for _, session := range others {
		if got := len(drain(session)); got != 0 {
			t.Fatalf("%s received %d message(s)", session.id, got)
		}
	}
}

// The legacy form names no sequence, and nothing read is an explicit null.
func TestReadCursorUpdatedLegacyShape(t *testing.T) {
	hub := newTestHub(availableTestAuthorizer{})
	session := registerForTest(hub, "c-1", caRecipient, caWorkspace)
	hub.PublishReadCursorUpdated(context.Background(), caWorkspace, TargetTypeDM, caChannel, caRecipient, ReadCursorPayload{UnreadEpoch: 1})
	if _, frame := oneEvent(t, session); !strings.Contains(frame, `"read_cursor":{"unread_epoch":1,"read_through":null}`) {
		t.Fatalf("frame = %s", frame)
	}
	hub.PublishReadCursorUpdated(context.Background(), caWorkspace, TargetTypeDM, caChannel, "", ReadCursorPayload{})
	if got := len(drain(session)); got != 0 {
		t.Fatalf("an event without a reader was delivered %d time(s)", got)
	}
}

func remoteReadEvent(eventType EventType) Event {
	return Event{
		SchemaVersion: CurrentEventSchemaVersion, Type: eventType,
		WorkspaceID: caWorkspace, TargetType: TargetTypeChannel, TargetID: caChannel,
		EventID: "b2c3d4e5-f6a7-4819-8a2b-3c4d5e6f7a8b", SourceInstanceID: "pod-a",
	}
}

func remoteReadCursor() Event {
	evt := remoteReadEvent(EventTypeReadCursorUpdated)
	cursor := readCursorAt(1)
	evt.RecipientUserID, evt.ReadCursor = caRecipient, &cursor
	return evt
}

func TestRemoteReadCursorIsDroppedWithoutAccess(t *testing.T) {
	for name, auth := range map[string]*recordingAuthorizer{
		"membership revoked": {allowed: false},
		"authorizer failed":  {allowed: true, err: errors.New("database unavailable")},
	} {
		t.Run(name, func(t *testing.T) {
			_, hubB, _ := twoHubsWithAuthorizer(t, auth)
			session := registerForTest(hubB, "c-1", caRecipient, caWorkspace)
			hubB.handleRemoteBusEvent(remoteReadCursor())
			if len(auth.recorded()) != 1 || len(drain(session)) != 0 {
				t.Fatalf("authorizer asked %d time(s); the event must be checked and dropped", len(auth.recorded()))
			}
		})
	}
}

// An instance without a session of the reader does not pay for the check.
func TestRemoteUserScopedEventWithoutALocalSessionAsksNothing(t *testing.T) {
	auth := &recordingAuthorizer{allowed: true}
	_, hubB, _ := twoHubsWithAuthorizer(t, auth)
	registerForTest(hubB, "c-other", caOther, caWorkspace)
	hubB.handleRemoteBusEvent(remoteReadCursor())
	if got := len(auth.recorded()); got != 0 {
		t.Fatalf("authorizer asked %d time(s) for nobody", got)
	}
}

func TestRemoteReadCursorRejectsWhatIsNotAPosition(t *testing.T) {
	bad := "not-a-uuid"
	for name, mutate := range map[string]func(*Event){
		"no position":       func(e *Event) { e.ReadCursor = nil },
		"negative epoch":    func(e *Event) { e.ReadCursor.UnreadEpoch = -1 },
		"no instant":        func(e *Event) { e.ReadCursor.ReadThrough.CreatedAt = time.Time{} },
		"bad message id":    func(e *Event) { e.ReadCursor.ReadThrough.MessageID = &bad },
		"no recipient":      func(e *Event) { e.RecipientUserID = "" },
		"addressed as user": func(e *Event) { e.TargetType = TargetTypeUser },
	} {
		t.Run(name, func(t *testing.T) {
			evt := remoteReadCursor()
			mutate(&evt)
			if got, ok := canonicalizeRemoteEvent(evt); ok {
				t.Fatalf("accepted %+v", got)
			}
		})
	}
}

// A position belongs to one event type, and nothing else rides along with it.
func TestRemoteReadCursorCarriesOnlyItsOwnBlock(t *testing.T) {
	evt := remoteReadCursor()
	evt.Members = &MembersAddedPayload{ActorUserID: caOther}
	evt.Reason = "leak"
	got, ok := canonicalizeRemoteEvent(evt)
	if !ok || got.ReadCursor == nil || got.Members != nil || got.Reason != "" {
		t.Fatalf("canonical = %+v, ok = %v", got, ok)
	}

	other := remoteReadCursor()
	other.Type = EventTypeConversationRead
	if got, ok := canonicalizeRemoteEvent(other); !ok || got.ReadCursor != nil {
		t.Fatalf("conversation.read relayed a position: %+v, ok = %v", got, ok)
	}
}

func TestReadCursorUpdatedSurvivesABusFailure(t *testing.T) {
	hub := newTestHub(availableTestAuthorizer{})
	hub.bus = &fakeBus{publishErr: errors.New("valkey unavailable")}
	session := registerForTest(hub, "c-1", caRecipient, caWorkspace)
	hub.PublishReadCursorUpdated(context.Background(), caWorkspace, TargetTypeDM, caChannel, caRecipient, readCursorAt(0))
	oneEvent(t, session)
}

// ── read_counts.invalidated ──────────────────────────────────────────────────

func openReadCounts(h *Hub) *Hub {
	WithReadCountsInvalidation(true)(h)
	return h
}

// readCountsHub is an open hub whose local queue a test drains by hand.
func readCountsHub(auth SubscriptionAuthorizer, bus BroadcastBus) *Hub {
	hub := openReadCounts(newTestHub(auth))
	hub.bus = bus
	hub.bcast = make(chan broadcastReq, 256)
	return hub
}

func TestReadCountsInvalidationIsClosedByDefault(t *testing.T) {
	bus := &fakeBus{}
	hub := NewHub(availableTestAuthorizer{}, newTestLogger(), bus, "closed")
	t.Cleanup(hub.Shutdown)
	if hub.readCounts != nil {
		t.Fatal("the gate is open without the option")
	}
	hub.InvalidateReadCounts(caWorkspace, TargetTypeChannel, caChannel)

	// Closed also for what another instance publishes.
	reader := newTestHub(availableTestAuthorizer{})
	reader.handleRemoteBusEvent(remoteReadEvent(EventTypeReadCountsInvalidated))
	if len(reader.remoteBcast) != 0 || bus.publishCount() != 0 {
		t.Fatal("a closed gate let a signal through")
	}
}

func TestReadCountsAreGatheredPerConversationAndNameNobody(t *testing.T) {
	bus := &fakeBus{}
	hub := readCountsHub(availableTestAuthorizer{}, bus)
	var readers sync.WaitGroup
	for range 50 {
		readers.Go(func() {
			hub.InvalidateReadCounts(caWorkspace, TargetTypeChannel, caChannel)
			hub.InvalidateReadCounts(caWorkspace, TargetTypeDM, caChannel)
		})
	}
	readers.Wait()
	hub.flushReadCounts()

	if len(hub.bcast) != 2 || bus.publishCount() != 2 {
		t.Fatalf("100 reads of 2 conversations: %d local, %d on the bus; want 2 and 2", len(hub.bcast), bus.publishCount())
	}
	var fields map[string]any
	if err := json.Unmarshal((<-hub.bcast).data, &fields); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	allowed := map[string]bool{
		"schema_version": true, "type": true, "workspace_id": true, "target_type": true, "target_id": true,
		"event_id": true, "source_instance_id": true, "created_at": true,
	}
	for field := range fields {
		if !allowed[field] {
			t.Fatalf("the signal carries %q: %v", field, fields)
		}
	}

	// Nothing new was read, so the next window says nothing.
	hub.flushReadCounts()
	if bus.publishCount() != 2 {
		t.Fatal("an empty window published")
	}
}

func TestReadCountsReauthorizeEverySubscriberAtDelivery(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		t.Run(fmt.Sprintf("allowed=%v", allowed), func(t *testing.T) {
			hub := readCountsHub(&recordingAuthorizer{allowed: allowed}, &fakeBus{})
			hub.revokeReq = make(chan revokeSubscriptionReq, 1)
			hub.quit = make(chan struct{})
			go func() {
				select {
				case req := <-hub.revokeReq:
					req.resp <- hub.applyRevocation(req)
				case <-hub.quit:
				}
			}()
			t.Cleanup(func() { close(hub.quit) })
			subscriber := registerForTest(hub, "c-1", caOther, caWorkspace)
			subscribeForTest(hub, subscriber, TargetTypeChannel, caChannel)
			unsubscribed := registerForTest(hub, "c-2", caRecipient, caWorkspace)

			hub.InvalidateReadCounts(caWorkspace, TargetTypeChannel, caChannel)
			hub.flushReadCounts()
			hub.handleBroadcast(<-hub.bcast)

			want := 0
			if allowed {
				want = 1
			}
			if got := len(drain(subscriber)); got != want {
				t.Fatalf("subscriber got %d, want %d", got, want)
			}
			if got := len(drain(unsubscribed)); got != 0 {
				t.Fatalf("a session outside the conversation got %d", got)
			}
		})
	}
}

func TestReadCountsPendingIsBounded(t *testing.T) {
	hub := readCountsHub(availableTestAuthorizer{}, &fakeBus{})
	for i := range readCountsMaxPending + 10 {
		hub.InvalidateReadCounts(caWorkspace, TargetTypeChannel, fmt.Sprint(i))
	}
	hub.InvalidateReadCounts(caWorkspace, TargetTypeUser, caOther)
	if got := len(hub.readCounts.pending); got != readCountsMaxPending {
		t.Fatalf("pending = %d, want the cap %d", got, readCountsMaxPending)
	}
}

func TestReadCountsRemoteSignalIsReducedToItsRoute(t *testing.T) {
	hub := readCountsHub(availableTestAuthorizer{}, &fakeBus{})
	evt := remoteReadEvent(EventTypeReadCountsInvalidated)
	cursor := readCursorAt(1)
	evt.ReadCursor, evt.Reason = &cursor, caOther
	evt.Members = &MembersAddedPayload{ActorUserID: caOther}
	hub.handleRemoteBusEvent(evt)
	if len(hub.remoteBcast) != 1 {
		t.Fatalf("queued %d, want 1", len(hub.remoteBcast))
	}
	if data := string((<-hub.remoteBcast).data); strings.Contains(data, caOther) || strings.Contains(data, "read_cursor") {
		t.Fatalf("relayed %s", data)
	}

	named, toUser := evt, evt
	named.RecipientUserID = caOther
	toUser.TargetType = TargetTypeUser
	hub.handleRemoteBusEvent(named)
	hub.handleRemoteBusEvent(toUser)
	if len(hub.remoteBcast) != 0 {
		t.Fatal("a signal naming a user was relayed")
	}
}

func TestReadCountsLoopSignalsLocallyDespiteTheBusAndStops(t *testing.T) {
	hub := newBusTestHub(availableTestAuthorizer{}, &fakeBus{publishErr: errors.New("valkey unavailable")})
	openReadCounts(hub)
	subscriber := registerForTest(hub, "c-1", caOther, caWorkspace)
	subscribeForTest(hub, subscriber, TargetTypeChannel, caChannel)
	hub.broadcastWG.Add(1)
	go hub.runReadCountsSignal(time.Millisecond)

	for round := range 2 {
		hub.InvalidateReadCounts(caWorkspace, TargetTypeChannel, caChannel)
		select {
		case <-subscriber.outbox:
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d: no signal", round)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := hub.ShutdownContext(ctx); err != nil {
		t.Fatalf("the loop outlived the hub: %v", err)
	}
}
