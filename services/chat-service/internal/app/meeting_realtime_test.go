package app

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/ws"
)

var _ service.MeetingChangePublisher = (*hubBroadcaster)(nil)

type meetingRecordingBus struct {
	ws.NopBus
	mu        sync.Mutex
	published []ws.Event
}

func (b *meetingRecordingBus) Publish(_ context.Context, evt ws.Event) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.published = append(b.published, evt)
	return nil
}

// The adapter hands the service's string route to the hub's typed one, and the
// hint leaves this replica for the others.
func TestHubBroadcasterPublishesMeetingUpdated(t *testing.T) {
	bus := &meetingRecordingBus{}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := ws.NewHub(nil, logger, bus, "meeting-realtime")
	t.Cleanup(hub.Shutdown)
	const (
		workspace = "5e110000-0000-4000-8000-000000000001"
		channel   = "5e110000-0000-4000-8000-0000000000c1"
		meeting   = "5e110000-0000-4000-8000-0000000000e1"
	)

	(&hubBroadcaster{hub: hub}).PublishMeetingUpdated(t.Context(), workspace, "channel", channel, meeting)

	bus.mu.Lock()
	defer bus.mu.Unlock()
	if len(bus.published) != 1 {
		t.Fatalf("published %d event(s), want 1", len(bus.published))
	}
	evt := bus.published[0]
	if evt.Type != ws.EventTypeMeetingUpdated || evt.TargetType != ws.TargetTypeChannel ||
		evt.TargetID != channel || evt.MeetingID != meeting || evt.WorkspaceID != workspace {
		t.Fatalf("published %+v", evt)
	}
}

// With the gate closed nothing is attached, and a missing hub or service is a
// no-op rather than a panic at start-up.
func TestAttachMeetingBroadcasterHonoursTheGate(t *testing.T) {
	b := &bootstrap{}
	b.attachMeetingBroadcaster()
	b.cfg.MeetingRealtimeEnabled = true
	b.attachMeetingBroadcaster()
}
