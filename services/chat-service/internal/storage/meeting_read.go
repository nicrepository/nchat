package storage

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// MeetingView is a meeting as a reader may see it: the size of its roster
// (issue #1057), and what the details of a meeting show without paging that
// roster (issue #1058) — how its participants answered, who organizes it and
// what this reader may do with it. The roster's route stays the only way to
// learn who takes part.
type MeetingView struct {
	Meeting          domain.Meeting
	ParticipantCount int
	RSVP             MeetingRSVPSummary
	// OrganizerName is empty when the organizer's account no longer exists.
	OrganizerName string
	// Capabilities is a hint for what a client offers, decided for this reader
	// under the same locks; every write decides again.
	Capabilities []domain.MeetingCapability
	// ViewerRSVP is this reader's own answer, empty off the roster (#1059).
	ViewerRSVP domain.MeetingRSVP
	// JoinWindow is when this reader may enter the meeting's call (#1060),
	// nil when they may not join it at all. It is what a client offers Entrar
	// by; the admission decides again under its own locks.
	JoinWindow *MeetingJoinWindow
}

// MeetingJoinWindow is when one reader may enter a meeting's call.
type MeetingJoinWindow struct {
	Opens, Closes time.Time
}

// MeetingRSVPSummary counts the roster by answer.
type MeetingRSVPSummary struct {
	Accepted, Tentative, Declined, Pending int
}

// ViewMeeting returns the meeting the actor may see now, without its roster
// (issue #1056). It is the authorized read a client refetches after a
// meeting.updated hint or a reconnect; the roster stays on its paginated route.
// Invisible, foreign and missing meetings are the same ErrNotFound.
//
// The counts are read under the same FOR SHARE on the meeting row that every
// roster change must pass with FOR UPDATE, so they are the roster of the same
// instant as the meeting returned.
func (s *PGXMeetingStore) ViewMeeting(ctx context.Context, scope MeetingScope) (MeetingView, error) {
	var view MeetingView
	err := s.withMeeting(ctx, scope, meetingRead, "", func(st *meetingTx) error {
		if err := domain.AuthorizeMeeting(st.meeting, st.actor, domain.MeetingCapabilityView); err != nil {
			return err
		}
		view.Meeting = st.meeting
		view.Capabilities = domain.MeetingViewerCapabilities(st.meeting, st.actor)
		view.ViewerRSVP = domain.MeetingViewerRSVP(st.meeting, st.actor)
		if slices.Contains(view.Capabilities, domain.MeetingCapabilityJoin) {
			opens, closes := domain.MeetingJoinWindow(st.meeting, st.actor)
			view.JoinWindow = &MeetingJoinWindow{Opens: opens.UTC(), Closes: closes.UTC()}
		}
		return scanMeetingViewFacts(st.tx.QueryRow(ctx, meetingViewFactsQuery,
			st.meeting.ID, st.meeting.OrganizerUserID), &view)
	})
	if err != nil {
		return MeetingView{}, err
	}
	return view, nil
}

// The organizer's name is the one meeting candidates are listed by.
const meetingViewFactsQuery = `SELECT count(*),
 count(*) FILTER (WHERE rsvp = 'accepted'),
 count(*) FILTER (WHERE rsvp = 'tentative'),
 count(*) FILTER (WHERE rsvp = 'declined'),
 count(*) FILTER (WHERE rsvp = 'pending'),
 (SELECT COALESCE(NULLIF(btrim(u.full_name), ''), u.display_name)
  FROM auth.users u WHERE u.id = $2::uuid AND u.deleted_at IS NULL)
 FROM chat.meeting_participants WHERE meeting_id = $1`

func scanMeetingViewFacts(row pgx.Row, view *MeetingView) error {
	var organizer *string
	if err := row.Scan(&view.ParticipantCount, &view.RSVP.Accepted, &view.RSVP.Tentative,
		&view.RSVP.Declined, &view.RSVP.Pending, &organizer); err != nil {
		return err
	}
	if organizer != nil {
		view.OrganizerName = *organizer
	}
	return nil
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
