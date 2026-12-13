package app

import "github.com/nicrepository/nchat/services/chat-service/internal/service"

// attachMeetingTimelineCards opens the meeting_scheduled anchor writer of issue
// #1057 when its rollout gate is open (see config.MeetingTimelineCardsEnabled).
// The reader half needs no wiring: every build renders the anchor.
//
// The anchor is written even without a hub — the card then appears on the next
// history read — and, with one, announced as the conversation.event every
// system message already uses.
func (b *bootstrap) attachMeetingTimelineCards() {
	if !b.cfg.MeetingTimelineCardsEnabled || b.services.meeting == nil {
		return
	}
	var publisher service.MeetingTimelinePublisher
	if b.realtime.hub != nil {
		publisher = b.broadcaster()
	}
	b.services.meeting.WithTimelineCards(publisher)
}
