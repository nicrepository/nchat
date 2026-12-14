package service

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

type meetingAnnouncement struct{ workspace, kind, target, meeting string }

type recordingMeetingPublisher struct {
	published []meetingAnnouncement
	ctxErr    []error
}

func (p *recordingMeetingPublisher) PublishMeetingUpdated(ctx context.Context, workspaceID, targetType, targetID, meetingID string) {
	p.published = append(p.published, meetingAnnouncement{workspaceID, targetType, targetID, meetingID})
	p.ctxErr = append(p.ctxErr, ctx.Err())
}

func (s *msStore) ViewMeeting(_ context.Context, scope storage.MeetingScope) (storage.MeetingView, error) {
	s.scope = scope
	if s.err != nil {
		return storage.MeetingView{}, s.err
	}
	return storage.MeetingView{Meeting: s.m, ParticipantCount: s.participantCount, JoinWindow: s.viewJoinWindow}, nil
}

func (s *msStore) MeetingConversation(_ context.Context, _, _ string) (*domain.MeetingConversation, error) {
	s.routeLookups++
	return s.conversation, s.routeErr
}

const msChannel = "5e110000-0000-4000-8000-0000000000c1"

func announcedMeeting(t *testing.T) domain.Meeting {
	t.Helper()
	conversation := &domain.MeetingConversation{Kind: domain.MeetingConversationChannel, ID: msChannel}
	m, err := domain.NewMeeting(msWorkspace, msActor, conversation, msInput().Details)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func publishingService(store *msStore) (*MeetingService, *recordingMeetingPublisher) {
	publisher := &recordingMeetingPublisher{}
	return NewMeetingService(store).WithChangePublisher(publisher, nil), publisher
}

func wantAnnouncement(t *testing.T, publisher *recordingMeetingPublisher, meetingID string) {
	t.Helper()
	want := meetingAnnouncement{msWorkspace, "channel", msChannel, meetingID}
	if len(publisher.published) != 1 || publisher.published[0] != want {
		t.Fatalf("published %+v, want exactly %+v", publisher.published, want)
	}
}

func TestMeetingWritesAnnounceAfterCommit(t *testing.T) {
	m := announcedMeeting(t)
	scope := storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}
	title := "Novo"
	writes := map[string]func(*MeetingService) error{
		"create": func(s *MeetingService) error { _, err := s.CreateMeeting(t.Context(), msInput()); return err },
		"update": func(s *MeetingService) error {
			_, err := s.UpdateMeeting(t.Context(), UpdateMeetingInput{Scope: scope, ExpectedVersion: 1, Patch: MeetingPatch{Title: &title}})
			return err
		},
		"cancel": func(s *MeetingService) error { _, err := s.CancelMeeting(t.Context(), scope, 1); return err },
	}
	for name, write := range writes {
		t.Run(name, func(t *testing.T) {
			store := &msStore{m: m, result: storage.MeetingCreationResult{Meeting: m}}
			svc, publisher := publishingService(store)
			if err := write(svc); err != nil {
				t.Fatal(err)
			}
			wantAnnouncement(t, publisher, m.ID)
		})
	}
}

func TestMeetingWritesDoNotAnnounceFailuresOrReplays(t *testing.T) {
	m := announcedMeeting(t)
	scope := storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}

	store := &msStore{m: m, result: storage.MeetingCreationResult{Meeting: m, Replayed: true}}
	svc, publisher := publishingService(store)
	if _, err := svc.CreateMeeting(t.Context(), msInput()); err != nil {
		t.Fatal(err)
	}
	store.err = domain.ErrMeetingStaleVersion
	title := "Novo"
	_, _ = svc.UpdateMeeting(t.Context(), UpdateMeetingInput{Scope: scope, ExpectedVersion: 1, Patch: MeetingPatch{Title: &title}})
	_, _ = svc.CancelMeeting(t.Context(), scope, 1)
	_, _ = svc.AddMeetingParticipant(t.Context(), scope, msOther, "")
	_ = svc.RemoveMeetingParticipant(t.Context(), scope, msOther)
	if len(publisher.published) != 0 || store.routeLookups != 0 {
		t.Fatalf("a replay or a rolled-back write was announced: %+v", publisher.published)
	}
}

func TestMeetingWithoutConversationHasNoRealtimeRoute(t *testing.T) {
	m, err := domain.NewMeeting(msWorkspace, msActor, nil, msInput().Details)
	if err != nil {
		t.Fatal(err)
	}
	store := &msStore{m: m, result: storage.MeetingCreationResult{Meeting: m}}
	svc, publisher := publishingService(store)
	if _, err := svc.CreateMeeting(t.Context(), msInput()); err != nil {
		t.Fatal(err)
	}
	_ = svc.RemoveMeetingParticipant(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}, msOther)
	if len(publisher.published) != 0 {
		t.Fatalf("published without a route: %+v", publisher.published)
	}
}

func TestMeetingRosterWritesAnnounceThroughTheResolvedRoute(t *testing.T) {
	m := announcedMeeting(t)
	scope := storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: strings.ToUpper(m.ID)}
	writes := map[string]func(*MeetingService) error{
		"add": func(s *MeetingService) error {
			_, err := s.AddMeetingParticipant(t.Context(), scope, msOther, "")
			return err
		},
		"role": func(s *MeetingService) error {
			_, err := s.ChangeMeetingParticipantRole(t.Context(), scope, msOther, domain.MeetingRoleCohost)
			return err
		},
		"remove": func(s *MeetingService) error { return s.RemoveMeetingParticipant(t.Context(), scope, msOther) },
		"invite-all": func(s *MeetingService) error {
			_, err := s.InviteAllMeetingParticipants(t.Context(), scope)
			return err
		},
	}
	for name, write := range writes {
		t.Run(name, func(t *testing.T) {
			store := &msStore{conversation: m.Conversation}
			svc, publisher := publishingService(store)
			if err := write(svc); err != nil {
				t.Fatal(err)
			}
			// The id is canonical whatever spelling the path used, so the
			// client's lookup by id matches.
			wantAnnouncement(t, publisher, m.ID)
		})
	}
}

func TestMeetingInviteAllWithNobodyAddedDoesNotAnnounce(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{conversation: m.Conversation, invited: 0, invitedSet: true}
	svc, publisher := publishingService(store)
	if _, err := svc.InviteAllMeetingParticipants(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}); err != nil {
		t.Fatal(err)
	}
	if len(publisher.published) != 0 || store.routeLookups != 0 {
		t.Fatalf("an empty invite-all was announced: %+v", publisher.published)
	}
}

// A failed route lookup costs the hint, never the committed write.
func TestMeetingRosterRouteFailureKeepsTheWrite(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{routeErr: errors.New("pool exhausted")}
	svc, publisher := publishingService(store)
	if err := svc.RemoveMeetingParticipant(t.Context(), storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}, msOther); err != nil {
		t.Fatalf("the committed write reported %v", err)
	}
	if len(publisher.published) != 0 {
		t.Fatalf("published without a route: %+v", publisher.published)
	}
}

// The hint survives a client that disconnects right after the commit.
func TestMeetingAnnouncementOutlivesTheRequestContext(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{m: m}
	svc, publisher := publishingService(store)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := svc.CancelMeeting(ctx, storage.MeetingScope{}, 1); err != nil {
		t.Fatal(err)
	}
	if len(publisher.ctxErr) != 1 || publisher.ctxErr[0] != nil {
		t.Fatalf("announcement ran on a cancelled context: %v", publisher.ctxErr)
	}
}

func TestMeetingServiceGetMeetingDelegatesTheAuthorizedRead(t *testing.T) {
	m := announcedMeeting(t)
	scope := storage.MeetingScope{WorkspaceID: msWorkspace, ActorID: msActor, MeetingID: m.ID}
	store := &msStore{m: m, participantCount: 3}
	got, err := NewMeetingService(store).GetMeeting(t.Context(), scope)
	if err != nil || got.Meeting != m || got.ParticipantCount != 3 || store.scope != scope {
		t.Fatalf("get = %+v, %v", got, err)
	}
	store.err = domain.ErrNotFound
	if _, err := NewMeetingService(store).GetMeeting(t.Context(), scope); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found = %v", err)
	}
}
