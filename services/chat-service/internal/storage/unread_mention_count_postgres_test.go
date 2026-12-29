package storage_test

import (
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The unread mention count (issue #1393), over the world seedReadState builds.

// notify writes the outbox rows a send writes: one per message, for one reader.
func notify(t *testing.T, pool *pgxpool.Pool, recipient, kind string, messageIDs ...string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO chat.notification_outbox (workspace_id, message_id, recipient_user_id, kind)
		SELECT m.workspace_id, m.id, $1, $2 FROM chat.messages m WHERE m.id = ANY($3::uuid[])`,
		recipient, kind, messageIDs); err != nil {
		t.Fatalf("notify %s of %v: %v", recipient, messageIDs, err)
	}
}

func requireMentions(t *testing.T, store *storage.PGXConversationReadStateStore, targetType, targetID string, want int) {
	t.Helper()
	states, err := store.ReadStates(t.Context(), rsWorkspace, rsReader)
	if err != nil {
		t.Fatalf("ReadStates: %v", err)
	}
	if got := states[targetType+"\x00"+targetID].UnreadMentionCount; got != want {
		t.Fatalf("%s %s: unread mentions = %d, want %d", targetType, targetID, got, want)
	}
}

func TestConversationReadStatePostgreSQL_CountsOnlyTheReadersOwnMentions(t *testing.T) {
	pool, store := readStatePostgres(t)
	notify(t, pool, rsReader, "mention", rsC2, rsC5, rsG1, rsForeign1, rsHidden1)
	// None of these is a mention of the reader.
	notify(t, pool, rsReader, "reply", rsC1)
	notify(t, pool, rsReader, "direct_message", rsD1, rsD2)
	notify(t, pool, rsSender, "mention", rsC3)

	requireMentions(t, store, storage.ConversationReadTargetChannel, rsChannel, 2)
	requireMentions(t, store, storage.ConversationReadTargetDM, rsGroup, 1)
	requireMentions(t, store, storage.ConversationReadTargetDM, rsDM, 0)
	states, err := store.ReadStates(t.Context(), rsWorkspace, rsReader)
	if err != nil {
		t.Fatalf("ReadStates: %v", err)
	}
	for _, key := range []string{"dm\x00" + rsHiddenDM, "channel\x00" + rsOtherCh} {
		if state, listed := states[key]; listed {
			t.Fatalf("%q must not be listed, got %+v", key, state)
		}
	}
}

func TestConversationReadStatePostgreSQL_ReadingAndMarkingUnreadMoveTheMentions(t *testing.T) {
	pool, store := readStatePostgres(t)
	const channel = storage.ConversationReadTargetChannel
	notify(t, pool, rsReader, "mention", rsC2, rsC5)
	notify(t, pool, rsReader, "mention", rsG1)

	state, err := store.MarkRead(t.Context(), rsWorkspace, rsReader, channel, rsChannel, ptr(rsC2), nil, false)
	if err != nil || state.UnreadMentionCount != 1 {
		t.Fatalf("after reading to c2: %+v, %v; want 1 mention", state, err)
	}
	if state, err = store.MarkRead(t.Context(), rsWorkspace, rsReader, channel, rsChannel, nil, nil, false); err != nil || state.UnreadMentionCount != 0 {
		t.Fatalf("after reading everything: %+v, %v; want none", state, err)
	}
	if state, err = store.MarkUnread(t.Context(), rsWorkspace, rsReader, channel, rsChannel, rsC2); err != nil || state.UnreadMentionCount != 2 {
		t.Fatalf("after marking c2 unread: %+v, %v; want 2", state, err)
	}
	// Reading the channel says nothing about the group.
	requireMentions(t, store, storage.ConversationReadTargetDM, rsGroup, 1)
}

func TestConversationReadStatePostgreSQL_DeletedMessagesAndLostAccessLeaveNoMention(t *testing.T) {
	pool, store := readStatePostgres(t)
	notify(t, pool, rsReader, "mention", rsC1, rsC2, rsG1)
	if _, _, err := storage.NewPGXMessageStore(pool).DeleteMessage(t.Context(), storage.DeleteMessageInput{
		WorkspaceID: rsWorkspace, MessageID: rsC1, RequesterID: rsSender,
	}); err != nil {
		t.Fatalf("delete c1: %v", err)
	}
	requireMentions(t, store, storage.ConversationReadTargetChannel, rsChannel, 1)

	if _, err := pool.Exec(t.Context(),
		`UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`, rsGroup, rsReader); err != nil {
		t.Fatalf("remove the reader from the group: %v", err)
	}
	states, err := store.ReadStates(t.Context(), rsWorkspace, rsReader)
	if err != nil {
		t.Fatalf("ReadStates: %v", err)
	}
	if state, listed := states["dm\x00"+rsGroup]; listed {
		t.Fatalf("a group the reader left must not be listed, got %+v", state)
	}
}

func TestConversationReadStatePostgreSQL_MentionsAreCappedLikeTheUnreadCount(t *testing.T) {
	pool, store := readStatePostgres(t)
	if _, err := pool.Exec(t.Context(), `
		WITH flood AS (
			INSERT INTO chat.messages (workspace_id, channel_id, sender_id, body_text, created_at)
			SELECT $1, $2, $3, 'flood', '2026-07-15T12:00:00Z'::timestamptz + i * interval '1 second'
			FROM generate_series(1, $5::int) i
			RETURNING id, workspace_id
		)
		INSERT INTO chat.notification_outbox (workspace_id, message_id, recipient_user_id, kind)
		SELECT workspace_id, id, $4, 'mention' FROM flood`,
		rsWorkspace, rsChannel, rsSender, rsReader, domain.MaxUnreadCountCap+5); err != nil {
		t.Fatalf("seed mentions: %v", err)
	}
	requireMentions(t, store, storage.ConversationReadTargetChannel, rsChannel, domain.MaxUnreadCountCap)
}

func TestConversationReadStatePostgreSQL_MentionsAreCountedWithMigration000083RolledBack(t *testing.T) {
	pool, store := readStatePostgres(t)
	notify(t, pool, rsReader, "mention", rsC2)
	if _, err := pool.Exec(t.Context(), readChatMigration(t, "000083_unread_mention_index.down.sql")); err != nil {
		t.Fatalf("roll 000083 back: %v", err)
	}
	requireMentions(t, store, storage.ConversationReadTargetChannel, rsChannel, 1)
}
