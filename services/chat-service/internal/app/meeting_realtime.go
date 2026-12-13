package app

import (
	"context"

	"github.com/nicrepository/nchat/services/chat-service/internal/ws"
)

// PublishMeetingUpdated adapts the hub for the issue #1056 meeting invalidation,
// converting the string targetType so the service layer keeps no ws import.
func (b *hubBroadcaster) PublishMeetingUpdated(ctx context.Context, workspaceID, targetType, targetID, meetingID string) {
	b.hub.PublishMeetingUpdated(ctx, workspaceID, ws.TargetType(targetType), targetID, meetingID)
}

// attachMeetingBroadcaster opens the meeting.updated writer when its rollout
// gate is open (see config.MeetingRealtimeEnabled). The reader half needs no
// wiring: every hub in this build accepts and fans the event out.
func (b *bootstrap) attachMeetingBroadcaster() {
	if !b.cfg.MeetingRealtimeEnabled || b.services.meeting == nil || b.realtime.hub == nil {
		return
	}
	b.services.meeting.WithChangePublisher(b.broadcaster(), b.logger)
}
