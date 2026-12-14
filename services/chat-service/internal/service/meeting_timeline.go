package service

import (
	"context"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// MeetingTimelinePublisher announces the system message that anchors a new
// meeting's card in its conversation (issue #1057). It is the conversation.event
// every system message already uses: route plus message id, which readers turn
// into an authorized message read.
type MeetingTimelinePublisher interface {
	PublishConversationEvent(ctx context.Context, workspaceID, targetType, targetID, messageID string)
}

// WithTimelineCards makes every new meeting with a conversation write its card
// anchor in the creating transaction, and announce it after the commit when a
// publisher is given. Without it (the rollout gate closed) creation writes no
// system message, so a release that cannot render the anchor never meets one.
func (s *MeetingService) WithTimelineCards(publisher MeetingTimelinePublisher) *MeetingService {
	s.timelineCards, s.timeline = true, publisher
	return s
}

// announceAnchor publishes the anchor a creation committed. Best-effort like
// every hint: a reader that misses it sees the card on its next history read.
func (s *MeetingService) announceAnchor(ctx context.Context, m domain.Meeting, messageID string) {
	if s.timeline == nil || messageID == "" || m.Conversation == nil {
		return
	}
	ctx, cancel := meetingPublishContext(ctx)
	defer cancel()
	s.timeline.PublishConversationEvent(ctx, m.WorkspaceID, string(m.Conversation.Kind), m.Conversation.ID, messageID)
}
