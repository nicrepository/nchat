package storage_test

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// mtAnchors returns the ids of the meeting_scheduled rows naming meetingID.
func mtAnchors(t *testing.T, ctx context.Context, pool *pgxpool.Pool, meetingID string) []string {
	t.Helper()
	rows, err := pool.Query(ctx, `SELECT id::text FROM chat.messages
 WHERE event_type = 'meeting_scheduled' AND event_payload->>'meeting_id' = $1`, meetingID)
	if err != nil {
		t.Fatalf("query anchors: %v", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return ids
}

func mtCardService(pool storage.Pool) *service.MeetingService {
	return service.NewMeetingService(storage.NewPGXMeetingStore(pool)).WithTimelineCards(nil)
}

// Issue #1057. One meeting, one anchor: written in the creating transaction,
// read back through the same authorized message read every reader uses, never
// duplicated by a replay, an edit or a cancellation — cancellation stays in the
// history as the same card.
func TestMeetingTimelineAnchorIsUniquePostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)
	created := maCreate(t, ctx, pool, maInput()) // gate closed: no anchor
	if anchors := mtAnchors(t, ctx, pool, created.Meeting.ID); len(anchors) != 0 {
		t.Fatalf("closed gate wrote %d anchor(s)", len(anchors))
	}

	input := maInput()
	input.IdempotencyKey = "meeting-card"
	result, err := mtCardService(pool).CreateMeeting(ctx, input)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	m := result.Meeting
	anchors := mtAnchors(t, ctx, pool, m.ID)
	if len(anchors) != 1 {
		t.Fatalf("anchors = %d, want 1", len(anchors))
	}

	message, err := storage.NewPGXMessageStore(pool).GetMessageByIDInWorkspace(ctx, mtWS, anchors[0], mtAttendee)
	if err != nil {
		t.Fatalf("read anchor: %v", err)
	}
	if message.Kind != domain.MessageKindSystem || message.EventType != string(domain.ConversationEventMeetingScheduled) ||
		message.EventPayload.MeetingID != m.ID || message.SenderID != mtOrganizer || message.ChannelID != mtChannel {
		t.Fatalf("anchor = %+v", message)
	}

	if replay, err := mtCardService(pool).CreateMeeting(ctx, input); err != nil || !replay.Replayed {
		t.Fatalf("replay = %+v, %v", replay, err)
	}
	title := "Planejamento revisto"
	store := storage.NewPGXMeetingStore(pool)
	if _, err := store.PatchMeeting(ctx, mtScope(mtOrganizer, m.ID), m.Version, storage.MeetingPatch{Title: &title}); err != nil {
		t.Fatalf("edit: %v", err)
	}
	mtMove(t, ctx, store, mtScope(mtOrganizer, m.ID), m.Version+1, domain.MeetingStatusCancelled)
	if got := mtAnchors(t, ctx, pool, m.ID); len(got) != 1 || got[0] != anchors[0] {
		t.Fatalf("anchors after replay/edit/cancel = %v, want the original %s", got, anchors[0])
	}
}

// The anchor follows the meeting's conversation kind, a meeting without one has
// no card, and a creation that rolls back leaves no anchor behind.
func TestMeetingTimelineAnchorFollowsTheConversationPostgreSQL(t *testing.T) {
	pool, ctx := meetingsPostgres(t)

	group := maInput()
	group.IdempotencyKey, group.Participants = "meeting-group", []storage.MeetingInvitee{{UserID: mtAttendee}}
	group.Conversation = &domain.MeetingConversation{Kind: domain.MeetingConversationDM, ID: mtGroup}
	inGroup, err := mtCardService(pool).CreateMeeting(ctx, group)
	if err != nil {
		t.Fatalf("create in group: %v", err)
	}
	anchors := mtAnchors(t, ctx, pool, inGroup.Meeting.ID)
	if len(anchors) != 1 {
		t.Fatalf("group anchors = %d, want 1", len(anchors))
	}
	var dmID string
	if err := pool.QueryRow(ctx, `SELECT COALESCE(dm_conversation_id::text, '') FROM chat.messages WHERE id = $1`,
		anchors[0]).Scan(&dmID); err != nil || dmID != mtGroup {
		t.Fatalf("group anchor target = %q, %v", dmID, err)
	}

	detached := maInput()
	detached.IdempotencyKey, detached.Conversation = "meeting-detached", nil
	alone, err := mtCardService(pool).CreateMeeting(ctx, detached)
	if err != nil {
		t.Fatalf("create without conversation: %v", err)
	}
	if got := mtAnchors(t, ctx, pool, alone.Meeting.ID); len(got) != 0 {
		t.Fatalf("a meeting without conversation has %d anchor(s)", len(got))
	}

	refused := maInput()
	refused.IdempotencyKey = "meeting-refused"
	refused.Participants = []storage.MeetingInvitee{{UserID: mtForeign}}
	if _, err := mtCardService(pool).CreateMeeting(ctx, refused); err == nil {
		t.Fatal("an ineligible invitee was accepted")
	}
	var leftovers int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM chat.messages
 WHERE event_type = 'meeting_scheduled' AND workspace_id = $1`, mtWS).Scan(&leftovers); err != nil || leftovers != 1 {
		t.Fatalf("anchors in the workspace = %d, %v; want only the group's", leftovers, err)
	}
}
