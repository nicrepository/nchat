package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// MeetingChangePublisher announces that a committed meeting changed (issue
// #1056). It is a route-only invalidation: readers refetch the meeting through
// the authorized read, so nothing but identifiers is handed over here.
type MeetingChangePublisher interface {
	PublishMeetingUpdated(ctx context.Context, workspaceID, targetType, targetID, meetingID string)
}

// WithChangePublisher makes every successful meeting or roster write announce
// itself after its commit. Without one (the rollout gate closed) writes are
// unchanged and readers converge by refetching on reconnect.
func (s *MeetingService) WithChangePublisher(publisher MeetingChangePublisher, logger *slog.Logger) *MeetingService {
	if logger == nil {
		logger = slog.Default()
	}
	s.publisher, s.logger = publisher, logger
	return s
}

// announceMeeting publishes for a meeting the write already returned.
func (s *MeetingService) announceMeeting(ctx context.Context, m domain.Meeting) {
	if s.publisher == nil || m.Conversation == nil {
		return
	}
	ctx, cancel := meetingPublishContext(ctx)
	defer cancel()
	s.publisher.PublishMeetingUpdated(ctx, m.WorkspaceID, string(m.Conversation.Kind), m.Conversation.ID, m.ID)
}

// announceRoster publishes for a roster write, which returns no meeting. The
// conversation is immutable, so resolving it after the commit names the same
// route the write had.
func (s *MeetingService) announceRoster(ctx context.Context, scope storage.MeetingScope) {
	if s.publisher == nil {
		return
	}
	meetingID, err := uuid.Parse(scope.MeetingID)
	if err != nil {
		return
	}
	ctx, cancel := meetingPublishContext(ctx)
	defer cancel()
	conversation, err := s.store.MeetingConversation(ctx, scope.WorkspaceID, meetingID.String())
	if err != nil {
		// The write is committed; the hint is not. Readers converge on their
		// next reconnect or visibility change. No ids in the line.
		s.logger.WarnContext(ctx, "meeting: realtime route lookup failed", "error", err)
		return
	}
	if conversation == nil {
		return
	}
	s.publisher.PublishMeetingUpdated(ctx, scope.WorkspaceID, string(conversation.Kind), conversation.ID, meetingID.String())
}

// meetingPublishContext detaches the announcement from the request: a client
// that disconnects right after the commit must not cancel the hint other
// readers depend on. The timeout bounds what a slow bus can cost the request.
func meetingPublishContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), DefaultPublishTimeout)
}
