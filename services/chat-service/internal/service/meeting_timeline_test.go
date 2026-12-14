package service

import (
	"context"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const msAnchor = "5e110000-0000-4000-8000-0000000000a1"

type anchorAnnouncement struct{ workspace, kind, target, message string }

type recordingTimelinePublisher struct {
	published []anchorAnnouncement
	ctxErr    []error
}

func (p *recordingTimelinePublisher) PublishConversationEvent(ctx context.Context, workspaceID, targetType, targetID, messageID string) {
	p.published = append(p.published, anchorAnnouncement{workspaceID, targetType, targetID, messageID})
	p.ctxErr = append(p.ctxErr, ctx.Err())
}

// Issue #1057: with the gate open, creation asks the store for the anchor in its
// own transaction and announces the row it wrote after the commit — detached
// from a request that may already be gone.
func TestMeetingCreationAnchorsTheCardAfterCommit(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{result: storage.MeetingCreationResult{Meeting: m, AnchorMessageID: msAnchor}}
	timeline := &recordingTimelinePublisher{}
	svc := NewMeetingService(store).WithTimelineCards(timeline)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	if _, err := svc.CreateMeeting(ctx, msInput()); err != nil {
		t.Fatal(err)
	}

	if !store.creation.TimelineAnchor {
		t.Fatal("creation did not ask for the anchor")
	}
	want := anchorAnnouncement{msWorkspace, "channel", msChannel, msAnchor}
	if len(timeline.published) != 1 || timeline.published[0] != want || timeline.ctxErr[0] != nil {
		t.Fatalf("published %+v (ctx %v), want exactly %+v", timeline.published, timeline.ctxErr, want)
	}
}

// Closed gate: no anchor is requested, so a release that cannot render one
// never meets one; and nothing is announced.
func TestMeetingCreationWithoutTheGateWritesNoAnchor(t *testing.T) {
	m := announcedMeeting(t)
	store := &msStore{result: storage.MeetingCreationResult{Meeting: m}}
	if _, err := NewMeetingService(store).CreateMeeting(t.Context(), msInput()); err != nil {
		t.Fatal(err)
	}
	if store.creation.TimelineAnchor {
		t.Fatal("creation asked for an anchor with the gate closed")
	}
}

// A replay wrote nothing, so announcing would make readers fetch a message that
// already reached them; a creation without an anchor (no conversation) has
// nothing to announce; and without a hub the anchor is still requested.
func TestMeetingAnchorIsAnnouncedOnlyWhenOneWasWritten(t *testing.T) {
	m := announcedMeeting(t)
	for name, result := range map[string]storage.MeetingCreationResult{
		"replay":    {Meeting: m, Replayed: true, AnchorMessageID: msAnchor},
		"no anchor": {Meeting: m},
	} {
		t.Run(name, func(t *testing.T) {
			timeline := &recordingTimelinePublisher{}
			svc := NewMeetingService(&msStore{result: result}).WithTimelineCards(timeline)
			if _, err := svc.CreateMeeting(t.Context(), msInput()); err != nil {
				t.Fatal(err)
			}
			if len(timeline.published) != 0 {
				t.Fatalf("announced %+v", timeline.published)
			}
		})
	}

	store := &msStore{result: storage.MeetingCreationResult{Meeting: m, AnchorMessageID: msAnchor}}
	if _, err := NewMeetingService(store).WithTimelineCards(nil).CreateMeeting(t.Context(), msInput()); err != nil {
		t.Fatal(err)
	}
	if !store.creation.TimelineAnchor {
		t.Fatal("a missing hub turned the anchor off")
	}
}
