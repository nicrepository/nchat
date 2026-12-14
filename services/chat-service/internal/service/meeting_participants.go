package service

import (
	"context"
	"strings"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func (s *MeetingService) ListMeetingParticipants(ctx context.Context, scope storage.MeetingScope, q storage.MeetingPageQuery) (storage.MeetingParticipantPage, error) {
	q, err := q.Normalize()
	if err != nil || q.Search != "" {
		return storage.MeetingParticipantPage{}, domain.ErrInvalidInput
	}
	return s.store.ListMeetingParticipants(ctx, scope, q)
}

func (s *MeetingService) ListMeetingCandidates(ctx context.Context, scope storage.MeetingCandidateScope, q storage.MeetingPageQuery) (storage.MeetingCandidatePage, error) {
	q, err := q.Normalize()
	if err != nil {
		return storage.MeetingCandidatePage{}, err
	}
	id, err := canonicalizeUserID(scope.Conversation.ID)
	if err != nil {
		return storage.MeetingCandidatePage{}, domain.ErrInvalidInput
	}
	if scope.Conversation.Kind != domain.MeetingConversationChannel && scope.Conversation.Kind != domain.MeetingConversationDM {
		return storage.MeetingCandidatePage{}, domain.ErrInvalidInput
	}
	scope.Conversation.ID = id
	return s.store.ListMeetingCandidates(ctx, scope, q)
}

func (s *MeetingService) AddMeetingParticipant(ctx context.Context, scope storage.MeetingScope, userID string, role domain.MeetingRole) (domain.MeetingParticipant, error) {
	id, err := canonicalizeUserID(strings.TrimSpace(userID))
	if err != nil {
		return domain.MeetingParticipant{}, domain.ErrInvalidInput
	}
	if role == "" {
		role = domain.MeetingRoleAttendee
	}
	if !assignableMeetingParticipantRole(role) {
		return domain.MeetingParticipant{}, domain.ErrInvalidInput
	}
	participant, err := s.store.AddMeetingParticipant(ctx, scope, id, role)
	if err != nil {
		return domain.MeetingParticipant{}, err
	}
	s.announceRoster(ctx, scope)
	return participant, nil
}

func (s *MeetingService) ChangeMeetingParticipantRole(ctx context.Context, scope storage.MeetingScope, userID string, role domain.MeetingRole) (domain.MeetingParticipant, error) {
	id, err := canonicalizeUserID(userID)
	if err != nil || !assignableMeetingParticipantRole(role) {
		return domain.MeetingParticipant{}, domain.ErrInvalidInput
	}
	participant, err := s.store.ChangeMeetingParticipantRole(ctx, scope, id, role)
	if err != nil {
		return domain.MeetingParticipant{}, err
	}
	s.announceRoster(ctx, scope)
	return participant, nil
}

func assignableMeetingParticipantRole(role domain.MeetingRole) bool {
	return role == domain.MeetingRoleAttendee || role == domain.MeetingRoleCohost
}

func (s *MeetingService) RemoveMeetingParticipant(ctx context.Context, scope storage.MeetingScope, userID string) error {
	id, err := canonicalizeUserID(userID)
	if err != nil {
		return domain.ErrInvalidInput
	}
	if err := s.store.RemoveMeetingParticipant(ctx, scope, id); err != nil {
		return err
	}
	// The removed participant still reads the conversation, so the hint reaches
	// them too and their refetch learns whether the meeting is still visible.
	s.announceRoster(ctx, scope)
	return nil
}

func (s *MeetingService) InviteAllMeetingParticipants(ctx context.Context, scope storage.MeetingScope) (int64, error) {
	added, err := s.store.InviteAllMeetingParticipants(ctx, scope)
	if err != nil {
		return 0, err
	}
	if added > 0 {
		s.announceRoster(ctx, scope)
	}
	return added, nil
}

// SetMeetingRSVP records the actor's own answer (issue #1059). Only a real
// change is announced: a repeated answer is a no-op for every reader, and not
// announcing it keeps a client that repeats itself from making every other
// reader refetch.
func (s *MeetingService) SetMeetingRSVP(ctx context.Context, scope storage.MeetingScope, rsvp domain.MeetingRSVP) (domain.MeetingParticipant, error) {
	if !rsvp.Answer() {
		return domain.MeetingParticipant{}, domain.ErrInvalidInput
	}
	change, err := s.store.SetMeetingRSVP(ctx, scope, rsvp)
	if err != nil {
		return domain.MeetingParticipant{}, err
	}
	if change.Changed {
		s.announceRoster(ctx, scope)
	}
	return change.Participant, nil
}
