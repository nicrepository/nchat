package ws

import (
	"context"
	"encoding/json"
	"testing"
)

// conversation.read reaches every session of the reader, here and on other
// instances, and nobody else.

func TestPublishConversationReadReachesEverySessionOfTheReaderOnly(t *testing.T) {
	hub := newTestHub(availableTestAuthorizer{})
	first := registerForTest(hub, "c-1", "user-reader", "ws-1")
	second := registerForTest(hub, "c-2", "user-reader", "ws-1")
	bystander := registerForTest(hub, "c-other", "user-other", "ws-1")
	foreign := registerForTest(hub, "c-foreign", "user-reader", "ws-2")

	hub.PublishConversationRead(context.Background(), "ws-1", TargetTypeDM, "dm-1", "user-reader")

	for name, client := range map[string]*Client{"first": first, "second": second} {
		messages := drain(client)
		if len(messages) != 1 {
			t.Fatalf("%s session got %d message(s), want 1", name, len(messages))
		}
		var evt Event
		if err := json.Unmarshal(messages[0], &evt); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if evt.Type != EventTypeConversationRead || evt.TargetType != TargetTypeDM || evt.TargetID != "dm-1" {
			t.Fatalf("%s session got %+v", name, evt)
		}
	}
	if got := len(drain(bystander)); got != 0 {
		t.Fatalf("another user received %d message(s)", got)
	}
	if got := len(drain(foreign)); got != 0 {
		t.Fatalf("a session in another workspace received %d message(s)", got)
	}
}

func TestPublishConversationReadWithoutReaderSendsNothing(t *testing.T) {
	hub := newTestHub(availableTestAuthorizer{})
	session := registerForTest(hub, "c-1", "user-reader", "ws-1")
	hub.PublishConversationRead(context.Background(), "ws-1", TargetTypeDM, "dm-1", "")
	if got := len(drain(session)); got != 0 {
		t.Fatalf("got %d message(s) for an event with no reader", got)
	}
}

func TestConversationReadCrossesInstancesToTheReaderOnly(t *testing.T) {
	hubA, hubB, bus := twoHubs(t)
	remote := registerForTest(hubB, "c-remote", caRecipient, caWorkspace)
	bystander := registerForTest(hubB, "c-bystander", caOther, caWorkspace)
	local := registerForTest(hubA, "c-local", caRecipient, caWorkspace)

	hubA.PublishConversationRead(context.Background(), caWorkspace, TargetTypeChannel, caChannel, caRecipient)
	deliverPublished(bus)

	if got := len(drain(remote)); got != 1 {
		t.Fatalf("reader's session on the other pod got %d, want 1", got)
	}
	if got := len(drain(local)); got != 1 {
		t.Fatalf("reader's session on the originating pod got %d, want exactly 1", got)
	}
	if got := len(drain(bystander)); got != 0 {
		t.Fatalf("another user on the other pod received %d message(s)", got)
	}
}

func TestPublishConversationUnreadReachesEverySessionOfTheReaderOnly(t *testing.T) {
	hub := newTestHub(availableTestAuthorizer{})
	first := registerForTest(hub, "c-1", "user-reader", "ws-1")
	second := registerForTest(hub, "c-2", "user-reader", "ws-1")
	bystander := registerForTest(hub, "c-other", "user-other", "ws-1")
	foreign := registerForTest(hub, "c-foreign", "user-reader", "ws-2")

	hub.PublishConversationUnread(context.Background(), "ws-1", TargetTypeChannel, "ch-1", "user-reader")

	for name, client := range map[string]*Client{"first": first, "second": second} {
		messages := drain(client)
		if len(messages) != 1 {
			t.Fatalf("%s session got %d message(s), want 1", name, len(messages))
		}
		var evt Event
		if err := json.Unmarshal(messages[0], &evt); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if evt.Type != EventTypeConversationUnread || evt.TargetType != TargetTypeChannel || evt.TargetID != "ch-1" {
			t.Fatalf("%s session got %+v", name, evt)
		}
	}
	if got := len(drain(bystander)); got != 0 {
		t.Fatalf("another user received %d message(s)", got)
	}
	if got := len(drain(foreign)); got != 0 {
		t.Fatalf("a session in another workspace received %d message(s)", got)
	}
}

func TestConversationUnreadCrossesInstancesToTheReaderOnly(t *testing.T) {
	hubA, hubB, bus := twoHubs(t)
	remote := registerForTest(hubB, "c-remote", caRecipient, caWorkspace)
	bystander := registerForTest(hubB, "c-bystander", caOther, caWorkspace)
	local := registerForTest(hubA, "c-local", caRecipient, caWorkspace)

	hubA.PublishConversationUnread(context.Background(), caWorkspace, TargetTypeChannel, caChannel, caRecipient)
	deliverPublished(bus)

	if got := len(drain(remote)); got != 1 {
		t.Fatalf("reader's session on the other pod got %d, want 1", got)
	}
	if got := len(drain(local)); got != 1 {
		t.Fatalf("reader's session on the originating pod got %d, want exactly 1", got)
	}
	if got := len(drain(bystander)); got != 0 {
		t.Fatalf("another user on the other pod received %d message(s)", got)
	}
}
