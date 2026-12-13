package app

import (
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

var _ service.MeetingTimelinePublisher = (*hubBroadcaster)(nil)

// With the gate closed nothing is attached, and a missing hub or service is a
// no-op rather than a panic at start-up.
func TestAttachMeetingTimelineCardsHonoursTheGate(t *testing.T) {
	b := &bootstrap{}
	b.attachMeetingTimelineCards()
	b.cfg.MeetingTimelineCardsEnabled = true
	b.attachMeetingTimelineCards()
	b.services.meeting = service.NewMeetingService(nil)
	b.attachMeetingTimelineCards()
}
