package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// ── fake stores ───────────────────────────────────────────────────────────────

type sidebarFakeWorkspaceStore struct {
	workspace domain.Workspace
	err       error
}

func (f *sidebarFakeWorkspaceStore) GetDefaultWorkspace(_ context.Context) (domain.Workspace, error) {
	return f.workspace, f.err
}
func (f *sidebarFakeWorkspaceStore) GetWorkspaceByID(_ context.Context, _ string) (domain.Workspace, error) {
	return domain.Workspace{}, nil
}
func (f *sidebarFakeWorkspaceStore) GetWorkspaceBySlug(_ context.Context, _ string) (domain.Workspace, error) {
	return domain.Workspace{}, nil
}

type sidebarFakeMemberStore struct {
	member domain.WorkspaceMember
	err    error
}

func (f *sidebarFakeMemberStore) AddWorkspaceMember(_ context.Context, _, _ string, _ domain.WorkspaceRole) (domain.WorkspaceMember, error) {
	return domain.WorkspaceMember{}, nil
}
func (f *sidebarFakeMemberStore) ActivateWorkspaceMember(_ context.Context, _, _ string) (domain.WorkspaceMember, error) {
	return domain.WorkspaceMember{}, nil
}
func (f *sidebarFakeMemberStore) GetWorkspaceMember(_ context.Context, _, _ string) (domain.WorkspaceMember, error) {
	return f.member, f.err
}
func (f *sidebarFakeMemberStore) GetEligibleDMMember(_ context.Context, _, _ string) (domain.WorkspaceMember, error) {
	return f.member, f.err
}
func (f *sidebarFakeMemberStore) SearchChannelMemberCandidates(_ context.Context, _, _, _, _ string, _ int) ([]domain.DMCandidate, error) {
	return nil, nil
}

func (f *sidebarFakeMemberStore) AddChannelMembers(_ context.Context, _, _, _ string, _ []string) (storage.AddMembersResult, error) {
	return storage.AddMembersResult{}, nil
}

func (f *sidebarFakeMemberStore) AddChannelMember(_ context.Context, _, _ string, _ domain.ChannelRole) (domain.ChannelMember, error) {
	return domain.ChannelMember{}, nil
}
func (f *sidebarFakeMemberStore) GetChannelMember(_ context.Context, _, _ string) (domain.ChannelMember, error) {
	return domain.ChannelMember{}, nil
}
func (f *sidebarFakeMemberStore) SearchChannelMembers(_ context.Context, _, _, _ string, _ int) ([]domain.MentionCandidate, error) {
	return nil, nil
}

func (f *sidebarFakeMemberStore) SearchDMConversationMembers(_ context.Context, _, _, _, _ string, _ int) ([]domain.MentionCandidate, error) {
	return nil, nil
}
func (f *sidebarFakeMemberStore) ListOnlineChannelMemberProfiles(_ context.Context, _, _ string, _ []string, _ int) (storage.ChannelMemberPage, error) {
	return storage.ChannelMemberPage{}, nil
}
func (f *sidebarFakeMemberStore) ListChannelMemberRoster(_ context.Context, _, _, _ string, _ int) (storage.ChannelRosterPage, error) {
	return storage.ChannelRosterPage{}, nil
}
func (f *sidebarFakeMemberStore) ListChannelMemberProfilesByIDs(_ context.Context, _, _ string, _ []string) ([]domain.CallParticipantProfile, error) {
	return nil, nil
}
func (f *sidebarFakeMemberStore) SearchDMCandidates(_ context.Context, _, _, _ string, _ int) ([]domain.DMCandidate, error) {
	return nil, nil
}
func (f *sidebarFakeMemberStore) RemoveChannelMemberByAdmin(_ context.Context, _, _, _, _ string) (domain.Message, error) {
	return domain.Message{}, nil
}

func (f *sidebarFakeMemberStore) RemoveChannelMember(_ context.Context, _, _, _ string) error {
	return nil
}
func (f *sidebarFakeMemberStore) EnsureGeneralMembership(_ context.Context, _, _ string) error {
	return nil
}
func (f *sidebarFakeMemberStore) SyncGeneralMemberships(_ context.Context, _ string) (int64, error) {
	return 0, nil
}

type sidebarFakeChannelStore struct {
	accesses        []storage.VisibleChannelAccess
	err             error
	listAccessCalls int
}

type sidebarFakeReadStateStore struct {
	states      map[string]domain.ConversationReadState
	statesErr   error
	markState   domain.ConversationReadState
	markErr     error
	markArgs    []string
	message     *string
	unreadEpoch *int64
	inOrder     bool
	unreadState domain.ConversationReadState
	unreadErr   error
	unreadArgs  []string
}

func (f *sidebarFakeReadStateStore) MarkRead(_ context.Context, workspaceID, userID, targetType, targetID string, lastReadMessageID *string, expectedUnreadEpoch *int64, sequenceOrder bool) (domain.ConversationReadState, error) {
	f.markArgs = []string{workspaceID, userID, targetType, targetID}
	f.message = lastReadMessageID
	f.unreadEpoch = expectedUnreadEpoch
	f.inOrder = sequenceOrder
	return f.markState, f.markErr
}

func (f *sidebarFakeReadStateStore) MarkUnread(_ context.Context, workspaceID, userID, targetType, targetID, messageID string) (domain.ConversationReadState, error) {
	f.unreadArgs = []string{workspaceID, userID, targetType, targetID, messageID}
	return f.unreadState, f.unreadErr
}

func (f *sidebarFakeReadStateStore) ReadStates(_ context.Context, _, _ string) (map[string]domain.ConversationReadState, error) {
	return f.states, f.statesErr
}

func (f *sidebarFakeChannelStore) CreateCategory(_ context.Context, _ storage.CreateCategoryInput) (domain.ChannelCategory, error) {
	return domain.ChannelCategory{}, nil
}
func (f *sidebarFakeChannelStore) CreateChannel(_ context.Context, _ storage.CreateChannelInput) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) GetCategoryByIDInWorkspace(_ context.Context, _, _ string) (domain.ChannelCategory, error) {
	return domain.ChannelCategory{}, nil
}
func (f *sidebarFakeChannelStore) GetChannelByID(_ context.Context, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) GetChannelByIDInWorkspace(_ context.Context, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) GetChannelAbout(_ context.Context, _, _ string) (storage.ConversationAbout, error) {
	return storage.ConversationAbout{}, nil
}

func (f *sidebarFakeChannelStore) GetVisibleChannelByID(_ context.Context, _, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) GetVisibleChannelBySlug(_ context.Context, _, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) ListChannelsByWorkspace(_ context.Context, _ string) ([]domain.Channel, error) {
	return nil, nil
}
func (f *sidebarFakeChannelStore) ListVisibleChannelsByUser(_ context.Context, _, _ string) ([]domain.Channel, error) {
	return nil, nil
}
func (f *sidebarFakeChannelStore) ListVisibleChannelAccessByUser(_ context.Context, _, _ string) ([]storage.VisibleChannelAccess, error) {
	f.listAccessCalls++
	return f.accesses, f.err
}
func (f *sidebarFakeChannelStore) UpdateChannel(_ context.Context, _ storage.UpdateChannelInput) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (f *sidebarFakeChannelStore) ArchiveChannel(_ context.Context, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}

type sidebarFakeDMStore struct {
	dms []domain.DMConversationWithParticipantIDs
	err error
}

type sidebarFakePinStore struct {
	pins      []storage.SidebarPin
	pinArgs   []string
	unpinArgs []string
	pinErr    error
	unpinErr  error
	listErr   error
}

func (f *sidebarFakePinStore) Pin(_ context.Context, workspaceID, userID, targetType, targetID string) error {
	f.pinArgs = []string{workspaceID, userID, targetType, targetID}
	return f.pinErr
}

func (f *sidebarFakePinStore) Unpin(_ context.Context, userID, targetType, targetID string) error {
	f.unpinArgs = []string{userID, targetType, targetID}
	return f.unpinErr
}

func (f *sidebarFakePinStore) ListVisible(_ context.Context, _, _ string) ([]storage.SidebarPin, error) {
	return f.pins, f.listErr
}

// Group rename and self-leave are not exercised here; these exist so the fake
// still satisfies storage.DMStore (issue #527).
func (f *sidebarFakeDMStore) SetGroupAvatarEmoji(context.Context, storage.SetGroupAvatarInput) error {
	return nil
}

func (f *sidebarFakeDMStore) RenameGroupConversation(context.Context, storage.RenameGroupInput) (storage.RenameGroupResult, error) {
	return storage.RenameGroupResult{}, nil
}

func (f *sidebarFakeDMStore) LeaveGroupConversation(context.Context, string, string, string) (storage.LeaveConversationResult, error) {
	return storage.LeaveConversationResult{}, nil
}

func (f *sidebarFakeDMStore) RemoveGroupParticipant(context.Context, string, string, string, string) (storage.RemoveGroupParticipantResult, error) {
	return storage.RemoveGroupParticipantResult{}, nil
}

func (f *sidebarFakeDMStore) CreateDirectConversation(_ context.Context, _ storage.CreateDirectConversationInput) (storage.CreateDirectConversationResult, error) {
	return storage.CreateDirectConversationResult{}, nil
}
func (f *sidebarFakeDMStore) SearchGroupParticipantCandidates(_ context.Context, _, _, _, _ string, _ int) ([]domain.DMCandidate, error) {
	return nil, nil
}

func (f *sidebarFakeDMStore) AddGroupParticipants(_ context.Context, _ storage.AddGroupParticipantsInput) (storage.AddMembersResult, error) {
	return storage.AddMembersResult{}, nil
}

func (f *sidebarFakeDMStore) ListParticipantProfiles(_ context.Context, _, _ string, _ int) (storage.DMParticipantPage, error) {
	return storage.DMParticipantPage{}, nil
}
func (f *sidebarFakeDMStore) ListParticipantProfilesByIDs(_ context.Context, _, _ string, _ []string) ([]domain.CallParticipantProfile, error) {
	return nil, nil
}

func (f *sidebarFakeDMStore) CreateGroupConversation(_ context.Context, _ storage.CreateGroupConversationInput) (domain.DMConversation, error) {
	return domain.DMConversation{}, nil
}
func (f *sidebarFakeDMStore) ListVisibleConversationsByUser(_ context.Context, _, _ string) ([]domain.DMConversation, error) {
	return nil, nil
}
func (f *sidebarFakeDMStore) ListVisibleConversationsWithParticipantIDs(_ context.Context, _, _ string) ([]domain.DMConversationWithParticipantIDs, error) {
	return f.dms, f.err
}
func (f *sidebarFakeDMStore) GetDirectCounterpartProfile(_ context.Context, _, _, _ string) (domain.DMDirectProfile, error) {
	return domain.DMDirectProfile{}, nil
}
func (f *sidebarFakeDMStore) GetConversationAbout(_ context.Context, _, _ string) (storage.ConversationAbout, error) {
	return storage.ConversationAbout{}, nil
}

func (f *sidebarFakeDMStore) GetVisibleConversationByID(_ context.Context, _, _, _ string) (domain.DMConversation, error) {
	return domain.DMConversation{}, nil
}

// ── helpers ───────────────────────────────────────────────────────────────────

const (
	sidebarUserID = "user-sidebar-test"
	sidebarWsID   = "ws-sidebar-1"
)

func activeWorkspace() domain.Workspace {
	return domain.Workspace{ID: sidebarWsID, Name: "NIC Labs", Slug: "default", Status: domain.WorkspaceStatusActive}
}

func activeMember() domain.WorkspaceMember {
	return domain.WorkspaceMember{WorkspaceID: sidebarWsID, UserID: sidebarUserID, Role: domain.WorkspaceRoleMember, Status: domain.MemberStatusActive}
}

func newSidebarService(
	ws storage.WorkspaceStore,
	ms storage.MemberStore,
	cs interface {
		ListVisibleChannelAccessByUser(context.Context, string, string) ([]storage.VisibleChannelAccess, error)
	},
	ds storage.DMStore,
) *service.SidebarService {
	return service.NewSidebarService(ws, cs, ms, ds) // real API: workspaces, channels, members, dms
}

func newPinnedSidebarService(pins storage.SidebarPinStore) (*service.SidebarService, *sidebarFakeChannelStore, *sidebarFakeDMStore) {
	channels := &sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{{Channel: domain.Channel{ID: "channel-1", Status: domain.ChannelStatusActive}}}}
	dms := &sidebarFakeDMStore{dms: []domain.DMConversationWithParticipantIDs{{DMConversation: domain.DMConversation{ID: "dm-1", Status: domain.DMConversationStatusActive}}}}
	return newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		channels,
		dms,
	).WithPins(pins), channels, dms
}

// ── tests ─────────────────────────────────────────────────────────────────────

func TestSidebarService_WorkspaceNotFound_ReturnsNotFound(t *testing.T) {
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{err: domain.ErrNotFound},
		&sidebarFakeMemberStore{},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}

func TestSidebarService_WorkspaceDisabled_ReturnsForbidden(t *testing.T) {
	ws := domain.Workspace{ID: sidebarWsID, Name: "NIC Labs", Slug: "default", Status: domain.WorkspaceStatusDisabled}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: ws},
		&sidebarFakeMemberStore{},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("expected ErrForbidden, got %v", err)
	}
}

func TestSidebarService_UserNotMember_ReturnsForbidden(t *testing.T) {
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{err: domain.ErrNotFound},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("expected ErrForbidden, got %v", err)
	}
}

func TestSidebarService_SuspendedMember_ReturnsForbidden(t *testing.T) {
	suspended := domain.WorkspaceMember{WorkspaceID: sidebarWsID, UserID: sidebarUserID, Role: domain.WorkspaceRoleMember, Status: domain.MemberStatusSuspended}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: suspended},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for suspended member, got %v", err)
	}
}

func TestSidebarService_LeftMember_ReturnsForbidden(t *testing.T) {
	left := domain.WorkspaceMember{WorkspaceID: sidebarWsID, UserID: sidebarUserID, Role: domain.WorkspaceRoleMember, Status: domain.MemberStatusLeft}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: left},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for left member, got %v", err)
	}
}

func TestSidebarService_ActiveMember_ReturnsChannelsAndDMs(t *testing.T) {
	accesses := []storage.VisibleChannelAccess{
		{Channel: domain.Channel{ID: "ch-1", WorkspaceID: sidebarWsID, Slug: "geral", Type: domain.ChannelTypePublic, IsGeneral: true, Status: domain.ChannelStatusActive}},
		{
			Channel: domain.Channel{ID: "ch-2", WorkspaceID: sidebarWsID, Slug: "eng", Type: domain.ChannelTypePrivate, Status: domain.ChannelStatusActive},
			ChannelMember: &domain.ChannelMember{
				ChannelID: "ch-2", UserID: sidebarUserID, Role: domain.ChannelRoleMember,
			},
		},
	}
	dms := []domain.DMConversationWithParticipantIDs{
		{
			DMConversation:         domain.DMConversation{ID: "dm-1", Type: domain.DMConversationTypeDirect},
			ParticipantIDs:         []string{sidebarUserID, "other-user"},
			CounterpartDisplayName: "Juliane Lino",
		},
	}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		&sidebarFakeChannelStore{accesses: accesses},
		&sidebarFakeDMStore{dms: dms},
	)
	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if data.Workspace.ID != sidebarWsID {
		t.Fatalf("expected workspace %q, got %q", sidebarWsID, data.Workspace.ID)
	}
	if len(data.Channels) != 2 {
		t.Fatalf("expected 2 channels, got %d", len(data.Channels))
	}
	for _, channel := range data.Channels {
		if !channel.CanWrite {
			t.Fatalf("visible active channel must be writable under the current policy: %+v", channel)
		}
	}
	if len(data.DMs) != 1 {
		t.Fatalf("expected 1 DM, got %d", len(data.DMs))
	}
	// The service must forward the storage-resolved counterpart untouched; it is
	// the handler's job to turn it into a display name.
	if data.DMs[0].CounterpartDisplayName != "Juliane Lino" {
		t.Fatalf("expected counterpart name to reach the caller, got %q", data.DMs[0].CounterpartDisplayName)
	}
}

// ISSUE #414 — the activity instant is decided by the storage query, which is
// where authorization is applied. This layer forwards it and, in particular,
// does not substitute created_at for a channel that has no messages: "never
// written in" has to survive the trip so the client can order on it.
func TestSidebarService_ForwardsActivityWithoutSubstitutingCreation(t *testing.T) {
	lastMessage := time.Date(2026, 7, 30, 18, 0, 0, 0, time.UTC)
	created := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	accesses := []storage.VisibleChannelAccess{
		{
			Channel:       domain.Channel{ID: "ch-active", WorkspaceID: sidebarWsID, Slug: "geral", Type: domain.ChannelTypePublic, Status: domain.ChannelStatusActive, CreatedAt: created},
			LastMessageAt: &lastMessage,
		},
		{
			Channel: domain.Channel{ID: "ch-empty", WorkspaceID: sidebarWsID, Slug: "vazio", Type: domain.ChannelTypePublic, Status: domain.ChannelStatusActive, CreatedAt: created},
		},
	}
	dms := []domain.DMConversationWithParticipantIDs{
		{
			DMConversation: domain.DMConversation{ID: "dm-active", Type: domain.DMConversationTypeDirect, CreatedAt: created},
			LastMessageAt:  &lastMessage,
		},
		{
			DMConversation: domain.DMConversation{ID: "dm-empty", Type: domain.DMConversationTypeGroup, CreatedAt: created},
		},
	}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		&sidebarFakeChannelStore{accesses: accesses},
		&sidebarFakeDMStore{dms: dms},
	)

	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := data.Channels[0].LastMessageAt; got == nil || !got.Equal(lastMessage) {
		t.Fatalf("expected the channel's activity instant to reach the caller, got %v", got)
	}
	if data.Channels[1].LastMessageAt != nil {
		t.Fatalf("a channel with no messages must report none, got %v", data.Channels[1].LastMessageAt)
	}
	if got := data.DMs[0].LastMessageAt; got == nil || !got.Equal(lastMessage) {
		t.Fatalf("expected the conversation's activity instant to reach the caller, got %v", got)
	}
	if data.DMs[1].LastMessageAt != nil {
		t.Fatalf("a conversation with no messages must report none, got %v", data.DMs[1].LastMessageAt)
	}
}

func TestSidebarService_EmptyChannelsAndDMs_ReturnsEmptySlices(t *testing.T) {
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		&sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{}},
		&sidebarFakeDMStore{dms: []domain.DMConversationWithParticipantIDs{}},
	)
	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if data.Channels == nil {
		t.Fatal("expected non-nil channels slice")
	}
	if data.DMs == nil {
		t.Fatal("expected non-nil DMs slice")
	}
}

func TestSidebarService_EmptyUserID_ReturnsInvalidInput(t *testing.T) {
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	)
	_, err := svc.GetSidebar(context.Background(), "")
	if err == nil {
		t.Fatal("expected error for empty userID, got nil")
	}
	if !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
}

func TestSidebarService_InfrastructureErrorsAreWrapped(t *testing.T) {
	storeErr := errors.New("store unavailable")
	tests := []struct {
		name     string
		ws       *sidebarFakeWorkspaceStore
		member   *sidebarFakeMemberStore
		channels *sidebarFakeChannelStore
		dms      *sidebarFakeDMStore
	}{
		{
			name:     "workspace",
			ws:       &sidebarFakeWorkspaceStore{err: storeErr},
			member:   &sidebarFakeMemberStore{},
			channels: &sidebarFakeChannelStore{},
			dms:      &sidebarFakeDMStore{},
		},
		{
			name:     "membership",
			ws:       &sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
			member:   &sidebarFakeMemberStore{err: storeErr},
			channels: &sidebarFakeChannelStore{},
			dms:      &sidebarFakeDMStore{},
		},
		{
			name:     "channels",
			ws:       &sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
			member:   &sidebarFakeMemberStore{member: activeMember()},
			channels: &sidebarFakeChannelStore{err: storeErr},
			dms:      &sidebarFakeDMStore{},
		},
		{
			name:     "direct messages",
			ws:       &sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
			member:   &sidebarFakeMemberStore{member: activeMember()},
			channels: &sidebarFakeChannelStore{},
			dms:      &sidebarFakeDMStore{err: storeErr},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			svc := newSidebarService(tt.ws, tt.member, tt.channels, tt.dms)
			_, err := svc.GetSidebar(context.Background(), sidebarUserID)
			if !errors.Is(err, storeErr) {
				t.Fatalf("expected wrapped store error, got %v", err)
			}
		})
	}
}

func TestSidebarService_NoChannelLeakage_PrivateOnlyIfMember(t *testing.T) {
	// The channel store's ListVisibleChannelAccessByUser is responsible for filtering,
	// but the service must pass both workspaceID and userID so the store can apply
	// visibility rules. We verify the service does not bypass these parameters.
	var capturedWorkspaceID, capturedUserID string

	cs := &capturingChannelStore{
		onList: func(wsID, uID string) {
			capturedWorkspaceID = wsID
			capturedUserID = uID
		},
	}

	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		cs,
		&sidebarFakeDMStore{},
	)
	_, _ = svc.GetSidebar(context.Background(), sidebarUserID)

	if capturedWorkspaceID != sidebarWsID {
		t.Fatalf("expected workspaceID %q passed to channels, got %q", sidebarWsID, capturedWorkspaceID)
	}
	if capturedUserID != sidebarUserID {
		t.Fatalf("expected userID %q passed to channels, got %q", sidebarUserID, capturedUserID)
	}
}

func TestSidebarService_CanWriteUsesDomainPolicyWithoutNPlusOne(t *testing.T) {
	store := &sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{
		{Channel: domain.Channel{ID: "public", WorkspaceID: sidebarWsID, Type: domain.ChannelTypePublic, Status: domain.ChannelStatusActive}},
		{Channel: domain.Channel{ID: "private", WorkspaceID: sidebarWsID, Type: domain.ChannelTypePrivate, Status: domain.ChannelStatusActive}},
		{
			Channel: domain.Channel{ID: "archived", WorkspaceID: sidebarWsID, Type: domain.ChannelTypePublic, Status: domain.ChannelStatusArchived},
			ChannelMember: &domain.ChannelMember{
				ChannelID: "archived", UserID: sidebarUserID, Role: domain.ChannelRoleMember,
			},
		},
	}}
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: activeMember()},
		store,
		&sidebarFakeDMStore{},
	)

	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("GetSidebar: %v", err)
	}
	if store.listAccessCalls != 1 {
		t.Fatalf("expected one batched channel access query, got %d", store.listAccessCalls)
	}
	if !data.Channels[0].CanWrite {
		t.Fatal("active public channel must follow CanWriteChannel=true")
	}
	if data.Channels[1].CanWrite {
		t.Fatal("private channel without membership must follow CanWriteChannel=false")
	}
	if data.Channels[2].CanWrite {
		t.Fatal("archived channel must follow CanWriteChannel=false")
	}
}

// capturingChannelStore records the args passed to ListVisibleChannelAccessByUser.
type capturingChannelStore struct {
	onList func(workspaceID, userID string)
}

func (c *capturingChannelStore) CreateCategory(_ context.Context, _ storage.CreateCategoryInput) (domain.ChannelCategory, error) {
	return domain.ChannelCategory{}, nil
}
func (c *capturingChannelStore) CreateChannel(_ context.Context, _ storage.CreateChannelInput) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) CreateChannelForActiveMember(_ context.Context, _ storage.CreateChannelInput) (storage.CreateChannelResult, error) {
	return storage.CreateChannelResult{}, nil
}
func (c *capturingChannelStore) GetCategoryByIDInWorkspace(_ context.Context, _, _ string) (domain.ChannelCategory, error) {
	return domain.ChannelCategory{}, nil
}
func (c *capturingChannelStore) GetChannelByID(_ context.Context, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) GetChannelByIDInWorkspace(_ context.Context, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) GetChannelAbout(_ context.Context, _, _ string) (storage.ConversationAbout, error) {
	return storage.ConversationAbout{}, nil
}

func (c *capturingChannelStore) GetVisibleChannelByID(_ context.Context, _, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) GetVisibleChannelBySlug(_ context.Context, _, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) ListChannelsByWorkspace(_ context.Context, _ string) ([]domain.Channel, error) {
	return nil, nil
}
func (c *capturingChannelStore) ListVisibleChannelsByUser(_ context.Context, workspaceID, userID string) ([]domain.Channel, error) {
	return nil, nil
}
func (c *capturingChannelStore) ListVisibleChannelAccessByUser(_ context.Context, workspaceID, userID string) ([]storage.VisibleChannelAccess, error) {
	if c.onList != nil {
		c.onList(workspaceID, userID)
	}
	return nil, nil
}
func (c *capturingChannelStore) UpdateChannel(_ context.Context, _ storage.UpdateChannelInput) (domain.Channel, error) {
	return domain.Channel{}, nil
}
func (c *capturingChannelStore) ArchiveChannel(_ context.Context, _, _ string) (domain.Channel, error) {
	return domain.Channel{}, nil
}

// CanCreateChannel reports what ChannelService.CreateChannel will actually do.
// Creation still takes no management role (BUG #393), so every active role sees
// true — except the guest, which RF-74 excludes. A returned sidebar stopped
// being proof of the condition when that exclusion landed, so the flag must
// track domain.CanCreateChannel rather than being constant: a guest offered the
// affordance would get a 403 from the route behind it.
func TestSidebarService_CanCreateChannelMatchesTheCreatePredicate(t *testing.T) {
	for _, tc := range []struct {
		role domain.WorkspaceRole
		want bool
	}{
		{domain.WorkspaceRoleOwner, true},
		{domain.WorkspaceRoleAdmin, true},
		{domain.WorkspaceRoleModerator, true},
		{domain.WorkspaceRoleMember, true},
		{domain.WorkspaceRoleGuest, false},
	} {
		t.Run(string(tc.role), func(t *testing.T) {
			member := activeMember()
			member.Role = tc.role
			svc := newSidebarService(
				&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
				&sidebarFakeMemberStore{member: member},
				&sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{}},
				&sidebarFakeDMStore{dms: nil},
			)
			data, err := svc.GetSidebar(context.Background(), sidebarUserID)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if data.CanCreateChannel != tc.want {
				t.Fatalf("CanCreateChannel = %v for active %s, want %v", data.CanCreateChannel, tc.role, tc.want)
			}
		})
	}
}

func TestSidebarService_GetSidebarAppliesOnlyVisiblePins(t *testing.T) {
	pinnedAt := time.Date(2026, 8, 12, 10, 0, 0, 0, time.UTC)
	pins := &sidebarFakePinStore{pins: []storage.SidebarPin{
		{TargetType: storage.SidebarPinTargetChannel, TargetID: "channel-1", PinnedAt: pinnedAt},
		{TargetType: storage.SidebarPinTargetDM, TargetID: "dm-1", PinnedAt: pinnedAt.Add(time.Minute)},
		// The store is the visibility boundary. A stale preference outside its
		// result must not be able to add a ghost conversation to the sidebar.
		{TargetType: storage.SidebarPinTargetChannel, TargetID: "removed-channel", PinnedAt: pinnedAt},
	}}
	svc, _, _ := newPinnedSidebarService(pins)

	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("GetSidebar: %v", err)
	}
	if data.Channels[0].PinnedAt == nil || !data.Channels[0].PinnedAt.Equal(pinnedAt) {
		t.Fatalf("channel pin not applied: %+v", data.Channels[0])
	}
	if data.DMs[0].PinnedAt == nil || !data.DMs[0].PinnedAt.Equal(pinnedAt.Add(time.Minute)) {
		t.Fatalf("DM pin not applied: %+v", data.DMs[0])
	}
	if len(data.Channels) != 1 || len(data.DMs) != 1 {
		t.Fatalf("pins must not create sidebar items: %+v", data)
	}
}

func TestSidebarService_GetSidebarAppliesAuthoritativeUnreadCountsWithoutCreatingRows(t *testing.T) {
	channelPoint := &domain.ReadThrough{CreatedAt: time.Date(2026, 7, 15, 10, 0, 0, 123456000, time.UTC)}
	readState := &sidebarFakeReadStateStore{states: map[string]domain.ConversationReadState{
		storage.ConversationReadTargetChannel + "\x00channel-1": {UnreadCount: 4, UnreadMentionCount: 3, ReadThrough: channelPoint},
		storage.ConversationReadTargetDM + "\x00dm-1":           {UnreadCount: 2, UnreadMentionCount: 1},
		storage.ConversationReadTargetChannel + "\x00removed":   {UnreadCount: 99},
	}}
	svc, _, _ := newPinnedSidebarService(nil)
	svc.WithReadState(readState)

	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("GetSidebar: %v", err)
	}
	if data.Channels[0].UnreadCount != 4 || data.DMs[0].UnreadCount != 2 {
		t.Fatalf("unread counts not applied: %+v", data)
	}
	if data.Channels[0].UnreadMentionCount != 3 || data.DMs[0].UnreadMentionCount != 1 {
		t.Fatalf("mention counts not applied: %+v", data)
	}
	// The point each count is counted from travels with it (#1082).
	if data.Channels[0].ReadThrough != channelPoint || data.DMs[0].ReadThrough != nil {
		t.Fatalf("read points not applied: %+v / %+v", data.Channels[0].ReadThrough, data.DMs[0].ReadThrough)
	}
	if len(data.Channels) != 1 || len(data.DMs) != 1 {
		t.Fatalf("read state must not create sidebar rows: %+v", data)
	}
}

func TestSidebarService_MarkConversationReadDerivesWorkspaceAndUser(t *testing.T) {
	readState := &sidebarFakeReadStateStore{markState: domain.ConversationReadState{UnreadCount: 3}}
	svc, _, _ := newPinnedSidebarService(nil)
	svc.WithReadState(readState)
	messageID := "22222222-2222-4222-8222-222222222222"

	state, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetChannel, "channel-1", &messageID, nil, false)
	if err != nil {
		t.Fatalf("MarkConversationRead: %v", err)
	}
	if state.UnreadCount != 3 {
		t.Fatalf("returned state = %+v, want the store's post-write state", state)
	}
	want := []string{sidebarWsID, sidebarUserID, service.ReadTargetChannel, "channel-1"}
	if len(readState.markArgs) != len(want) {
		t.Fatalf("MarkRead arguments = %#v, want %#v", readState.markArgs, want)
	}
	for i := range want {
		if readState.markArgs[i] != want[i] {
			t.Fatalf("MarkRead argument %d = %q, want %q", i, readState.markArgs[i], want[i])
		}
	}
	if readState.message == nil || *readState.message != messageID {
		t.Fatalf("last message = %v, want %q", readState.message, messageID)
	}
}

func TestSidebarService_PinConversationDerivesWorkspaceAndUserFromContext(t *testing.T) {
	pins := &sidebarFakePinStore{}
	svc, _, _ := newPinnedSidebarService(pins)

	if err := svc.PinConversation(context.Background(), sidebarUserID, service.PinTargetChannel, "channel-1"); err != nil {
		t.Fatalf("PinConversation: %v", err)
	}
	want := []string{sidebarWsID, sidebarUserID, service.PinTargetChannel, "channel-1"}
	if len(pins.pinArgs) != len(want) {
		t.Fatalf("Pin arguments = %#v, want %#v", pins.pinArgs, want)
	}
	for i := range want {
		if pins.pinArgs[i] != want[i] {
			t.Fatalf("Pin argument %d = %q, want %q", i, pins.pinArgs[i], want[i])
		}
	}
}

func TestSidebarService_PinConversationRejectsInactiveMembership(t *testing.T) {
	pins := &sidebarFakePinStore{}
	member := activeMember()
	member.Status = domain.MemberStatusSuspended
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: member},
		&sidebarFakeChannelStore{},
		&sidebarFakeDMStore{},
	).WithPins(pins)

	err := svc.PinConversation(context.Background(), sidebarUserID, service.PinTargetChannel, "private-channel")
	if !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("expected ErrForbidden, got %v", err)
	}
	if pins.pinArgs != nil {
		t.Fatalf("store must not receive unauthorized pin: %#v", pins.pinArgs)
	}
}

func TestSidebarService_PinAndUnpinRequireConfiguredStore(t *testing.T) {
	svc, _, _ := newPinnedSidebarService(nil)
	if err := svc.PinConversation(context.Background(), sidebarUserID, service.PinTargetChannel, "channel-1"); err == nil {
		t.Fatal("expected unavailable pin store error")
	}
	if err := svc.UnpinConversation(context.Background(), sidebarUserID, service.PinTargetDM, "dm-1"); err == nil {
		t.Fatal("expected unavailable pin store error")
	}
}

func TestSidebarService_UnpinConversationUsesAuthenticatedUser(t *testing.T) {
	pins := &sidebarFakePinStore{}
	svc, _, _ := newPinnedSidebarService(pins)
	if err := svc.UnpinConversation(context.Background(), sidebarUserID, service.PinTargetDM, "dm-1"); err != nil {
		t.Fatalf("UnpinConversation: %v", err)
	}
	want := []string{sidebarUserID, service.PinTargetDM, "dm-1"}
	if len(pins.unpinArgs) != len(want) {
		t.Fatalf("Unpin arguments = %#v, want %#v", pins.unpinArgs, want)
	}
	for i := range want {
		if pins.unpinArgs[i] != want[i] {
			t.Fatalf("Unpin argument %d = %q, want %q", i, pins.unpinArgs[i], want[i])
		}
	}
}

// The sidebar's can_rename is presentation only, but it must agree exactly with
// the predicate the write path enforces (issue #527): an item the menu offers
// and the server then refuses is a worse outcome than an item that is absent.
//
// domain.CanManageWorkspace admits owner and admin and nobody else — the
// moderator row is the one that matters, since RF-74 deliberately left it out of
// workspace administration.
func TestSidebarService_CanRenameMatchesTheUpdatePredicate(t *testing.T) {
	for _, tc := range []struct {
		role domain.WorkspaceRole
		want bool
	}{
		{domain.WorkspaceRoleOwner, true},
		{domain.WorkspaceRoleAdmin, true},
		{domain.WorkspaceRoleModerator, false},
		{domain.WorkspaceRoleMember, false},
		{domain.WorkspaceRoleGuest, false},
	} {
		t.Run(string(tc.role), func(t *testing.T) {
			member := activeMember()
			member.Role = tc.role
			svc := newSidebarService(
				&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
				&sidebarFakeMemberStore{member: member},
				&sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{
					{Channel: domain.Channel{ID: "ch-1", WorkspaceID: sidebarWsID, Slug: "infra", Type: domain.ChannelTypePublic}},
				}},
				&sidebarFakeDMStore{dms: nil},
			)
			data, err := svc.GetSidebar(context.Background(), sidebarUserID)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if len(data.Channels) != 1 {
				t.Fatalf("channels = %d, want 1", len(data.Channels))
			}
			if data.Channels[0].CanRename != tc.want {
				t.Fatalf("CanRename = %v for active %s, want %v", data.Channels[0].CanRename, tc.role, tc.want)
			}
		})
	}
}

// #geral is immutable in the write path (UpdateChannel refuses it and the SQL
// carries is_general = false), so no role makes it renameable.
func TestSidebarService_CanRenameIsFalseForTheGeneralChannel(t *testing.T) {
	member := activeMember()
	member.Role = domain.WorkspaceRoleOwner
	svc := newSidebarService(
		&sidebarFakeWorkspaceStore{workspace: activeWorkspace()},
		&sidebarFakeMemberStore{member: member},
		&sidebarFakeChannelStore{accesses: []storage.VisibleChannelAccess{
			{Channel: domain.Channel{
				ID: "ch-geral", WorkspaceID: sidebarWsID, Slug: "geral",
				Type: domain.ChannelTypePublic, IsGeneral: true,
			}},
		}},
		&sidebarFakeDMStore{dms: nil},
	)

	data, err := svc.GetSidebar(context.Background(), sidebarUserID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if data.Channels[0].CanRename {
		t.Fatal("CanRename = true for #geral, which the write path refuses for every role")
	}
}

type recordingReadPublisher struct {
	calls       [][5]string
	unreadCalls [][4]string
	cursors     []announcedCursor
	// invalidated must stay empty: no read or mark-as-unread is a source of read
	// counts, even for a publisher that could carry the signal (#1364).
	invalidated [][3]string
}

type announcedCursor struct {
	route [4]string
	state domain.ConversationReadState
}

func (p *recordingReadPublisher) PublishReadCursorUpdated(_ context.Context, workspaceID, targetType, targetID, userID string, state domain.ConversationReadState) {
	p.cursors = append(p.cursors, announcedCursor{[4]string{workspaceID, targetType, targetID, userID}, state})
}

func (p *recordingReadPublisher) InvalidateReadCounts(workspaceID, targetType, targetID string) {
	p.invalidated = append(p.invalidated, [3]string{workspaceID, targetType, targetID})
}

func (p *recordingReadPublisher) PublishConversationRead(_ context.Context, workspaceID, targetType, targetID, userID string) {
	p.calls = append(p.calls, [5]string{workspaceID, targetType, targetID, userID})
}

func (p *recordingReadPublisher) PublishConversationUnread(_ context.Context, workspaceID, targetType, targetID, userID string) {
	p.unreadCalls = append(p.unreadCalls, [4]string{workspaceID, targetType, targetID, userID})
}

func TestSidebarService_MarkConversationReadAnnouncesCommittedReadsOnly(t *testing.T) {
	publisher := &recordingReadPublisher{}
	readState := &sidebarFakeReadStateStore{}
	svc, _, _ := newPinnedSidebarService(nil)
	svc.WithReadState(readState).WithConversationReadPublisher(publisher)

	if _, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetDM, "dm-1", nil, nil, false); err != nil {
		t.Fatalf("MarkConversationRead: %v", err)
	}
	want := [5]string{sidebarWsID, service.ReadTargetDM, "dm-1", sidebarUserID}
	if len(publisher.calls) != 1 || publisher.calls[0] != want {
		t.Fatalf("announcements = %#v, want one %#v", publisher.calls, want)
	}

	// A stale read whose expected epoch no longer matches the persisted row must
	// not emit conversation.read (#1316).
	staleEpoch := int64(0)
	readState.markState = domain.ConversationReadState{UnreadEpoch: 1}
	if _, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetDM, "dm-1", nil, &staleEpoch, false); err != nil {
		t.Fatalf("stale MarkConversationRead: %v", err)
	}
	if len(publisher.calls) != 1 {
		t.Fatalf("a stale read announced conversation.read: %#v", publisher.calls)
	}

	readState.markErr = errors.New("write failed")
	if _, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetDM, "dm-1", nil, nil, false); err == nil {
		t.Fatal("a failed write reported success")
	}
	if len(publisher.calls) != 1 {
		t.Fatalf("a read that did not commit was announced: %#v", publisher.calls)
	}

	// Access lost after the store's write (#1217, H3): the write may stand, but
	// the caller no longer reads the conversation, so nothing is announced.
	readState.markErr = domain.ErrNotFound
	if _, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetDM, "dm-1", nil, nil, false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("revoked read: err = %v, want ErrNotFound", err)
	}
	if len(publisher.calls) != 1 {
		t.Fatalf("a read by a caller who lost access was announced: %#v", publisher.calls)
	}
}

func TestSidebarService_MarkConversationUnreadAnnouncesCommittedOnly(t *testing.T) {
	publisher := &recordingReadPublisher{}
	readState := &sidebarFakeReadStateStore{
		unreadState: domain.ConversationReadState{UnreadCount: 3, UnreadEpoch: 1},
	}
	svc, _, _ := newPinnedSidebarService(nil)
	svc.WithReadState(readState).WithConversationReadPublisher(publisher)

	if _, err := svc.MarkConversationUnread(context.Background(), sidebarUserID, service.ReadTargetChannel, "ch-1", ""); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("empty message_id: got %v, want ErrInvalidInput", err)
	}

	state, err := svc.MarkConversationUnread(context.Background(), sidebarUserID, service.ReadTargetChannel, "ch-1", "msg-1")
	if err != nil {
		t.Fatalf("MarkConversationUnread: %v", err)
	}
	if state.UnreadCount != 3 || state.UnreadEpoch != 1 {
		t.Fatalf("state = %+v, want unread=3 epoch=1", state)
	}
	want := [4]string{sidebarWsID, service.ReadTargetChannel, "ch-1", sidebarUserID}
	if len(publisher.unreadCalls) != 1 || publisher.unreadCalls[0] != want {
		t.Fatalf("unread announcements = %#v, want one %#v", publisher.unreadCalls, want)
	}

	readState.unreadErr = domain.ErrNotFound
	if _, err := svc.MarkConversationUnread(context.Background(), sidebarUserID, service.ReadTargetChannel, "ch-1", "msg-2"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("inaccessible target: err = %v, want ErrNotFound", err)
	}
	if len(publisher.unreadCalls) != 1 {
		t.Fatalf("failed unread announced: %#v", publisher.unreadCalls)
	}
}

// read_cursor.updated follows the row (issue #1222): announced only for a write
// that moved it, with the stored state. The cumulative cursor never signals read
// counts (#1364).
func TestSidebarService_ReadCursorIsAnnouncedOnlyWhenTheRowMoved(t *testing.T) {
	epoch := int64(1)
	moved := domain.ConversationReadState{Moved: true, UnreadEpoch: 1, ReadThrough: &domain.ReadThrough{}}
	overtaken := domain.ConversationReadState{Moved: true, UnreadEpoch: 2}
	for _, tc := range []struct {
		name                 string
		state                domain.ConversationReadState
		err                  error
		wantRead, wantCursor int
	}{
		{name: "advance", state: moved, wantRead: 1, wantCursor: 1},
		{name: "nothing changed", state: domain.ConversationReadState{UnreadEpoch: 1}, wantRead: 1},
		{name: "refused for its older epoch", state: domain.ConversationReadState{UnreadEpoch: 2}},
		// Stored, then overtaken by a mark-as-unread before the read-back: the
		// state announced is the newer one.
		{name: "moved and overtaken", state: overtaken, wantCursor: 1},
		{name: "write failed", err: errors.New("write failed")},
		{name: "access lost after the write", err: domain.ErrNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			publisher := &recordingReadPublisher{}
			svc, _, _ := newPinnedSidebarService(nil)
			svc.WithReadState(&sidebarFakeReadStateStore{markState: tc.state, markErr: tc.err}).WithConversationReadPublisher(publisher)
			if _, err := svc.MarkConversationRead(context.Background(), sidebarUserID, service.ReadTargetDM, "dm-1", nil, &epoch, false); !errors.Is(err, tc.err) {
				t.Fatalf("err = %v, want %v", err, tc.err)
			}
			if len(publisher.calls) != tc.wantRead || len(publisher.cursors) != tc.wantCursor || len(publisher.invalidated) != 0 {
				t.Fatalf("announced %d read, %d cursor, %d counts; want %d, %d, 0", len(publisher.calls),
					len(publisher.cursors), len(publisher.invalidated), tc.wantRead, tc.wantCursor)
			}
			if tc.wantCursor == 0 {
				return
			}
			want := announcedCursor{[4]string{sidebarWsID, service.ReadTargetDM, "dm-1", sidebarUserID}, tc.state}
			if publisher.cursors[0] != want {
				t.Fatalf("announced %+v", publisher.cursors[0])
			}
		})
	}
}

// A mark-as-unread is the reader's own business: their sessions get the new
// epoch and position, and nobody is told the counts may have changed.
func TestSidebarService_MarkUnreadAnnouncesTheRewoundCursorPrivately(t *testing.T) {
	publisher := &recordingReadPublisher{}
	readState := &sidebarFakeReadStateStore{unreadState: domain.ConversationReadState{UnreadEpoch: 4}}
	svc, _, _ := newPinnedSidebarService(nil)
	svc.WithReadState(readState).WithConversationReadPublisher(publisher)
	if _, err := svc.MarkConversationUnread(context.Background(), sidebarUserID, service.ReadTargetChannel, "ch-1", "msg-1"); err != nil {
		t.Fatalf("MarkConversationUnread: %v", err)
	}
	readState.unreadErr = domain.ErrNotFound
	if _, err := svc.MarkConversationUnread(context.Background(), sidebarUserID, service.ReadTargetChannel, "ch-1", "msg-1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
	if len(publisher.cursors) != 1 || publisher.cursors[0].state.UnreadEpoch != 4 || len(publisher.invalidated) != 0 {
		t.Fatalf("announced %+v, invalidated %v", publisher.cursors, publisher.invalidated)
	}
}
