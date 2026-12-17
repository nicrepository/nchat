package storage_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
	"github.com/nicrepository/nchat/services/notification-service/internal/storage"
)

func TestNotificationCenterSummaryScopesByPrincipal(t *testing.T) {
	mock := newPushMock(t)
	mock.ExpectQuery(`FROM chat\.notification_outbox o.*o\.read_at IS NULL.*NOT\s+EXISTS`).
		WithArgs(testWorkspace, testUser).
		WillReturnRows(pgxmock.NewRows([]string{"unread", "high", "normal", "low"}).AddRow(7, 3, 3, 1))

	summary, err := storage.NewPGXNotificationCenterStore(mock).Summary(context.Background(), testPrincipal())
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if summary.UnreadCount != 7 || summary.ByPriority.High != 3 || summary.ByPriority.Normal != 3 || summary.ByPriority.Low != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Fatalf("unmet expectations: %v", err)
	}
}

func TestNotificationCenterSummaryPropagatesQueryError(t *testing.T) {
	mock := newPushMock(t)
	mock.ExpectQuery(`FROM chat\.notification_outbox o`).
		WithArgs(testWorkspace, testUser).
		WillReturnError(errors.New("db down"))

	_, err := storage.NewPGXNotificationCenterStore(mock).Summary(context.Background(), testPrincipal())
	if err == nil {
		t.Fatal("expected error, got nil")
	}
}

func TestNotificationCenterListUnreadOnlyAndAll(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	cols := []string{
		"id", "kind", "priority", "source_type", "message_id", "channel_id", "dm_conversation_id",
		"occurred_at", "read_at", "sender_id", "sender_display_name", "sender_avatar_url",
		"conversation_name", "is_group_dm", "body_preview", "has_attachments", "message_removed",
	}

	t.Run("unreadOnly true filters read_at and chat read_state and sanitizes preview", func(t *testing.T) {
		mock := newPushMock(t)
		mock.ExpectQuery(`chat\.channel_visible_to_user.*AND o\.read_at IS NULL\s+AND NOT`).
			WithArgs(testWorkspace, testUser, 20).
			WillReturnRows(pgxmock.NewRows(cols).AddRow(
				"notif-1", "mention", "high", "message", "msg-1", "ch-1", "", now, (*time.Time)(nil),
				"sender-1", "Alice\u202e", "/avatar/alice.png", "#geral", false,
				"Ei @[Bob](mention:user:11111111-1111-4111-8111-111111111111)\nolha isso", true, false,
			))

		items, err := storage.NewPGXNotificationCenterStore(mock).List(context.Background(), testPrincipal(), 20, true)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if len(items) != 1 || items[0].ID != "notif-1" || items[0].ChannelID != "ch-1" || items[0].ReadAt != nil {
			t.Fatalf("unexpected items: %+v", items)
		}
		if items[0].SenderDisplayName != "Alice" || items[0].ConversationName != "#geral" ||
			items[0].BodyPreview != "Ei @Bob olha isso" || !items[0].HasAttachments {
			t.Fatalf("unexpected enriched fields: %+v", items[0])
		}
		if err := mock.ExpectationsWereMet(); err != nil {
			t.Fatalf("unmet expectations: %v", err)
		}
	})

	t.Run("unreadOnly false returns read and unread items", func(t *testing.T) {
		mock := newPushMock(t)
		readAt := now.Add(time.Minute)
		mock.ExpectQuery(`FROM chat\.notification_outbox o`).
			WithArgs(testWorkspace, testUser, 10).
			WillReturnRows(pgxmock.NewRows(cols).AddRow(
				"notif-2", "direct_message", "normal", "message", "msg-2", "", "dm-1", now, &readAt,
				"sender-2", "Bruno", "", "Equipe", true, "Tudo pronto", false, false,
			))

		items, err := storage.NewPGXNotificationCenterStore(mock).List(context.Background(), testPrincipal(), 10, false)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if len(items) != 1 || items[0].DMConversationID != "dm-1" || items[0].ReadAt == nil || !items[0].IsGroupDM {
			t.Fatalf("unexpected items: %+v", items)
		}
	})

	t.Run("includes webhook origin fallback in sender projection", func(t *testing.T) {
		mock := newPushMock(t)
		mock.ExpectQuery(`LEFT JOIN chat\.message_webhook_origins mwo`).
			WithArgs(testWorkspace, testUser, 10).
			WillReturnRows(pgxmock.NewRows(cols).AddRow(
				"notif-wh", "mention", "high", "message", "msg-wh", "ch-1", "", now, (*time.Time)(nil),
				"wh-1", "NIC Support", "https://cdn.example.com/bot.png", "#suporte", false,
				"Ei @[Bob](mention:user:11111111-1111-4111-8111-111111111111)", false, false,
			))

		items, err := storage.NewPGXNotificationCenterStore(mock).List(context.Background(), testPrincipal(), 10, true)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if len(items) != 1 || items[0].SenderDisplayName != "NIC Support" || items[0].SenderAvatarURL != "https://cdn.example.com/bot.png" {
			t.Fatalf("unexpected webhook notification item: %+v", items)
		}
	})
}

func TestNotificationCenterMarkRead(t *testing.T) {
	t.Run("updates scoped row and returns refreshed summary", func(t *testing.T) {
		mock := newPushMock(t)
		mock.ExpectQuery(`UPDATE chat\.notification_outbox`).
			WithArgs(testWorkspace, testUser, "notif-1").
			WillReturnRows(pgxmock.NewRows([]string{"id"}).AddRow("notif-1"))
		mock.ExpectQuery(`FROM chat\.notification_outbox`).
			WithArgs(testWorkspace, testUser).
			WillReturnRows(pgxmock.NewRows([]string{"unread", "high", "normal", "low"}).AddRow(2, 1, 1, 0))

		summary, err := storage.NewPGXNotificationCenterStore(mock).MarkRead(context.Background(), testPrincipal(), "notif-1")
		if err != nil {
			t.Fatalf("MarkRead: %v", err)
		}
		if summary.UnreadCount != 2 {
			t.Fatalf("UnreadCount = %d, want 2", summary.UnreadCount)
		}
		if err := mock.ExpectationsWereMet(); err != nil {
			t.Fatalf("unmet expectations: %v", err)
		}
	})

	t.Run("returns ErrNotificationNotFound when row does not belong to principal", func(t *testing.T) {
		mock := newPushMock(t)
		mock.ExpectQuery(`UPDATE chat\.notification_outbox`).
			WithArgs(testWorkspace, testUser, "notif-other").
			WillReturnError(pgx.ErrNoRows)

		_, err := storage.NewPGXNotificationCenterStore(mock).MarkRead(context.Background(), testPrincipal(), "notif-other")
		if !errors.Is(err, domain.ErrNotificationNotFound) {
			t.Fatalf("err = %v, want ErrNotificationNotFound", err)
		}
	})
}

func TestNotificationCenterMarkAllRead(t *testing.T) {
	mock := newPushMock(t)
	mock.ExpectExec(`UPDATE chat\.notification_outbox`).
		WithArgs(testWorkspace, testUser).
		WillReturnResult(pgxmock.NewResult("UPDATE", 4))
	mock.ExpectQuery(`FROM chat\.notification_outbox`).
		WithArgs(testWorkspace, testUser).
		WillReturnRows(pgxmock.NewRows([]string{"unread", "high", "normal", "low"}).AddRow(0, 0, 0, 0))

	marked, summary, err := storage.NewPGXNotificationCenterStore(mock).MarkAllRead(context.Background(), testPrincipal())
	if err != nil {
		t.Fatalf("MarkAllRead: %v", err)
	}
	if marked != 4 || summary.UnreadCount != 0 {
		t.Fatalf("marked=%d summary=%+v, want marked=4 unread=0", marked, summary)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Fatalf("unmet expectations: %v", err)
	}
}
