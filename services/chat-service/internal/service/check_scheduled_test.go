package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// Issue #1395: a schedule is refused for what a send would be refused for.
func TestMessageService_CheckScheduled(t *testing.T) {
	asks := domain.ScheduledExtras{AcknowledgementRequired: true}
	tests := []struct {
		name       string
		targetType string
		channelErr error
		dmErr      error
		refErr     error
		recipients int
		extras     domain.ScheduledExtras
		want       error
	}{
		{name: "channel", targetType: domain.ScheduledTargetChannel, extras: asks, recipients: 3},
		{name: "conversation", targetType: domain.ScheduledTargetDM},
		{name: "channel the sender cannot see", targetType: domain.ScheduledTargetChannel,
			channelErr: domain.ErrNotFound, want: domain.ErrNotFound},
		{name: "conversation the sender is not in", targetType: domain.ScheduledTargetDM,
			dmErr: domain.ErrNotFound, want: domain.ErrNotFound},
		{name: "unknown target", targetType: "workspace", want: domain.ErrInvalidInput},
		{name: "reply to a message from elsewhere", targetType: domain.ScheduledTargetChannel,
			refErr: domain.ErrInvalidMessageReference, extras: domain.ScheduledExtras{ParentMessageID: ackParentID},
			want: domain.ErrInvalidMessageReference},
		{name: "asks too many people", targetType: domain.ScheduledTargetChannel, extras: asks,
			recipients: domain.MaxAcknowledgementRecipients + 1, want: domain.ErrAcknowledgementRecipientsExceeded},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			svc := service.NewMessageService(
				&fakeChannelStore{visibleChannel: publicActiveChannel("ws-1", "t-1"), getVisibleErr: tt.channelErr},
				&fakeDMStore{visibleConversation: activeDMConversation("ws-1", "t-1"), getVisibleErr: tt.dmErr},
				&fakeMessageStore{validateRefTargetErr: tt.refErr, acknowledgementRecipients: tt.recipients},
			)
			err := svc.CheckScheduled(context.Background(), service.ScheduleMessageInput{
				WorkspaceID: "ws-1", SenderID: user1, TargetType: tt.targetType, TargetID: "t-1", ScheduledExtras: tt.extras,
			})
			if !errors.Is(err, tt.want) {
				t.Fatalf("CheckScheduled = %v, want %v", err, tt.want)
			}
		})
	}
}
