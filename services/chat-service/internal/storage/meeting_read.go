package storage

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// ViewMeeting returns the meeting the actor may see now, without its roster
// (issue #1056). It is the authorized read a client refetches after a
// meeting.updated hint or a reconnect; the roster stays on its paginated route.
// Invisible, foreign and missing meetings are the same ErrNotFound.
func (s *PGXMeetingStore) ViewMeeting(ctx context.Context, scope MeetingScope) (domain.Meeting, error) {
	var meeting domain.Meeting
	err := s.withMeeting(ctx, scope, meetingRead, "", func(st *meetingTx) error {
		if err := domain.AuthorizeMeeting(st.meeting, st.actor, domain.MeetingCapabilityView); err != nil {
			return err
		}
		meeting = st.meeting
		return nil
	})
	return meeting, err
}

// MeetingConversation returns the conversation a meeting is attached to, or nil
// when it has none.
//
// It authorizes nothing and is never exposed to a client: it only addresses a
// post-commit meeting.updated, whose recipients the hub re-authorizes per
// subscriber. The conversation is immutable, so reading it after the commit
// cannot route the hint somewhere the write did not happen.
func (s *PGXMeetingStore) MeetingConversation(ctx context.Context, workspaceID, meetingID string) (*domain.MeetingConversation, error) {
	workspace, errWorkspace := uuid.Parse(workspaceID)
	meeting, errMeeting := uuid.Parse(meetingID)
	if errors.Join(errWorkspace, errMeeting) != nil {
		return nil, domain.ErrInvalidInput
	}
	var channelID, dmID *string
	err := s.pool.QueryRow(ctx, `SELECT channel_id::text, dm_conversation_id::text
 FROM chat.meetings WHERE id = $1 AND workspace_id = $2`, meeting.String(), workspace.String()).Scan(&channelID, &dmID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, domain.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return meetingConversationFromColumns(channelID, dmID), nil
}

func meetingConversationFromColumns(channelID, dmID *string) *domain.MeetingConversation {
	switch {
	case channelID != nil:
		return &domain.MeetingConversation{Kind: domain.MeetingConversationChannel, ID: *channelID}
	case dmID != nil:
		return &domain.MeetingConversation{Kind: domain.MeetingConversationDM, ID: *dmID}
	default:
		return nil
	}
}
