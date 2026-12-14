package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"regexp"
	"slices"
	"strings"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

type meetingStore interface {
	ListMeetingParticipants(context.Context, storage.MeetingScope, storage.MeetingPageQuery) (storage.MeetingParticipantPage, error)
	ListMeetingCandidates(context.Context, storage.MeetingCandidateScope, storage.MeetingPageQuery) (storage.MeetingCandidatePage, error)
	AddMeetingParticipant(context.Context, storage.MeetingScope, string, domain.MeetingRole) (domain.MeetingParticipant, error)
	ChangeMeetingParticipantRole(context.Context, storage.MeetingScope, string, domain.MeetingRole) (domain.MeetingParticipant, error)
	RemoveMeetingParticipant(context.Context, storage.MeetingScope, string) error
	InviteAllMeetingParticipants(context.Context, storage.MeetingScope) (int64, error)
	CreateMeetingWithParticipants(context.Context, storage.MeetingCreation) (storage.MeetingCreationResult, error)
	PatchMeeting(context.Context, storage.MeetingScope, int64, storage.MeetingPatch) (domain.Meeting, error)
	TransitionMeeting(context.Context, storage.MeetingScope, int64, domain.MeetingStatus) (domain.Meeting, error)
	ViewMeeting(context.Context, storage.MeetingScope) (storage.MeetingView, error)
	SetMeetingRSVP(context.Context, storage.MeetingScope, domain.MeetingRSVP) (storage.MeetingRSVPChange, error)
	MeetingConversation(ctx context.Context, workspaceID, meetingID string) (*domain.MeetingConversation, error)
}

type MeetingService struct {
	store         meetingStore
	publisher     MeetingChangePublisher
	logger        *slog.Logger
	timelineCards bool
	timeline      MeetingTimelinePublisher
	meetingCalls  bool
}

func NewMeetingService(store meetingStore) *MeetingService { return &MeetingService{store: store} }

type CreateMeetingInput struct {
	WorkspaceID    string
	ActorID        string
	Details        domain.MeetingDetails
	Conversation   *domain.MeetingConversation
	Participants   []storage.MeetingInvitee
	IdempotencyKey string
}

type CreateMeetingResult struct {
	Meeting  domain.Meeting
	Replayed bool
}

var meetingCreationKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func (s *MeetingService) CreateMeeting(ctx context.Context, input CreateMeetingInput) (CreateMeetingResult, error) {
	creation, err := normalizeMeetingCreation(input)
	if err != nil {
		return CreateMeetingResult{}, err
	}
	creation.TimelineAnchor = s.timelineCards
	result, err := s.store.CreateMeetingWithParticipants(ctx, creation)
	if err != nil {
		return CreateMeetingResult{}, err
	}
	// A replay committed nothing new; announcing it again would only cost
	// every reader a refetch.
	if !result.Replayed {
		s.announceAnchor(ctx, result.Meeting, result.AnchorMessageID)
		s.announceMeeting(ctx, result.Meeting)
	}
	return CreateMeetingResult{Meeting: result.Meeting, Replayed: result.Replayed}, nil
}

func normalizeMeetingCreation(input CreateMeetingInput) (storage.MeetingCreation, error) {
	key := input.IdempotencyKey
	if !meetingCreationKeyPattern.MatchString(key) {
		return storage.MeetingCreation{}, domain.ErrInvalidInput
	}
	m, err := domain.NewMeeting(input.WorkspaceID, input.ActorID, input.Conversation, input.Details)
	if err != nil {
		return storage.MeetingCreation{}, err
	}
	participants, err := normalizeMeetingInvitees(m.OrganizerUserID, input.Participants)
	if err != nil {
		return storage.MeetingCreation{}, err
	}
	hash, err := meetingCreationHash(m, participants)
	if err != nil {
		return storage.MeetingCreation{}, domain.ErrInvalidInput
	}
	return storage.MeetingCreation{Meeting: m, Participants: participants, IdempotencyKey: key, RequestHash: hash}, nil
}

func normalizeMeetingInvitees(organizer string, raw []storage.MeetingInvitee) ([]storage.MeetingInvitee, error) {
	participants := make([]storage.MeetingInvitee, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, p := range raw {
		id, err := canonicalizeUserID(strings.TrimSpace(p.UserID))
		if err != nil || id == organizer || seen[id] {
			return nil, domain.ErrInvalidInput
		}
		if p.Role == "" {
			p.Role = domain.MeetingRoleAttendee
		}
		if p.Role != domain.MeetingRoleAttendee && p.Role != domain.MeetingRoleCohost {
			return nil, domain.ErrInvalidInput
		}
		seen[id] = true
		participants = append(participants, storage.MeetingInvitee{UserID: id, Role: p.Role})
	}
	slices.SortFunc(participants, func(a, b storage.MeetingInvitee) int { return strings.Compare(a.UserID, b.UserID) })
	return participants, nil
}

// Hash only normalized, persisted intent. Struct field order and sorted invitees
// are stable; generated identity and execution timestamps are not intent.
func meetingCreationHash(m domain.Meeting, participants []storage.MeetingInvitee) (string, error) {
	intent := struct {
		Schema       string
		Details      domain.MeetingDetails
		Conversation *domain.MeetingConversation
		Participants []storage.MeetingInvitee
	}{"meeting-create/v1", m.MeetingDetails, m.Conversation, participants}
	encoded, err := json.Marshal(intent)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

// MeetingPatch is shared with the transactional store; the service never
// resolves omitted values from a separate read.
type MeetingPatch = storage.MeetingPatch

type UpdateMeetingInput struct {
	Scope           storage.MeetingScope
	ExpectedVersion int64
	Patch           MeetingPatch
}

func (s *MeetingService) UpdateMeeting(ctx context.Context, input UpdateMeetingInput) (domain.Meeting, error) {
	if input.ExpectedVersion < 1 || input.Patch == (MeetingPatch{}) {
		return domain.Meeting{}, domain.ErrInvalidInput
	}
	m, err := s.store.PatchMeeting(ctx, input.Scope, input.ExpectedVersion, input.Patch)
	if err != nil {
		return domain.Meeting{}, err
	}
	s.announceMeeting(ctx, m)
	return m, nil
}

func (s *MeetingService) CancelMeeting(ctx context.Context, scope storage.MeetingScope, expectedVersion int64) (domain.Meeting, error) {
	if expectedVersion < 1 {
		return domain.Meeting{}, domain.ErrInvalidInput
	}
	m, err := s.store.TransitionMeeting(ctx, scope, expectedVersion, domain.MeetingStatusCancelled)
	if err != nil {
		return domain.Meeting{}, err
	}
	// A repeated cancel is a no-op that still announces: an extra refetch is
	// harmless, and it lets a reader that missed the first hint converge.
	s.announceMeeting(ctx, m)
	return m, nil
}

// GetMeeting returns the meeting as the actor may see it now (issue #1056),
// with its roster size (issue #1057). It is the authorized read a client
// refetches after an invalidation.
// GetMeeting reads the meeting as the actor may see it. The join window is
// told only while meeting calls are open (#1060): a client offers Entrar by
// it, and must not offer a call this server would refuse.
func (s *MeetingService) GetMeeting(ctx context.Context, scope storage.MeetingScope) (storage.MeetingView, error) {
	view, err := s.store.ViewMeeting(ctx, scope)
	if err != nil {
		return storage.MeetingView{}, err
	}
	if !s.meetingCalls {
		view.JoinWindow = nil
	}
	return view, nil
}

// WithMeetingCalls says whether meeting calls are open (issue #1060).
func (s *MeetingService) WithMeetingCalls(enabled bool) *MeetingService {
	s.meetingCalls = enabled
	return s
}
