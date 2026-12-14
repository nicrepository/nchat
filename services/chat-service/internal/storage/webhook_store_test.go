package storage_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func webhookPublicCols() []string {
	return []string{
		"id", "workspace_id", "channel_id", "dm_conversation_id",
		"direction", "name", "avatar_url", "target_url", "events", "credential_hint",
		"enabled", "consent_status", "consented_by",
		"health_status", "consecutive_failures",
		"last_delivery_at", "last_delivery_status", "last_delivery_error", "next_retry_at",
		"created_by", "created_at", "updated_at",
	}
}

func webhookPublicRow(id, wsID, chID, dmID, dir string, now time.Time) []any {
	return []any{
		id, wsID, chID, dmID,
		dir, "GitHub", "", "https://hooks.example.com/1", []string{"message.created"}, "nchat_whk_abcd…",
		true, "not_required", "",
		"active", 0,
		(*time.Time)(nil), (*int)(nil), "", (*time.Time)(nil),
		"user-1", now, now,
	}
}

func TestPGXWebhookStore_ResolveActor(t *testing.T) {
	t.Run("channel private moderator", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`SELECT wm\.role, c\.type`).
			WithArgs("ws-1", "ch-1", "user-1").
			WillReturnRows(pgxmock.NewRows([]string{"role", "type", "cm_role", "is_creator", "ap_role"}).
				AddRow("member", "private", "moderator", false, "member"))
		actor, err := storage.NewPGXWebhookStore(mock).ResolveActor(context.Background(),
			domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}, "user-1")
		if err != nil {
			t.Fatal(err)
		}
		if actor.Kind != domain.WebhookConversationPrivateChannel || !actor.CanManage() {
			t.Fatalf("unexpected actor: %+v", actor)
		}
		checkExpectations(t, mock)
	})

	t.Run("direct message participant", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`SELECT wm\.role, dc\.type`).
			WithArgs("ws-1", "dm-1", "user-2").
			WillReturnRows(pgxmock.NewRows([]string{"role", "type", "is_creator", "ap_role"}).
				AddRow("member", "direct", false, ""))
		actor, err := storage.NewPGXWebhookStore(mock).ResolveActor(context.Background(),
			domain.WebhookTarget{WorkspaceID: "ws-1", DMConversationID: "dm-1"}, "user-2")
		if err != nil {
			t.Fatal(err)
		}
		if actor.Kind != domain.WebhookConversationDirect || !actor.RequiresConsent() {
			t.Fatalf("unexpected actor: %+v", actor)
		}
		checkExpectations(t, mock)
	})

	t.Run("missing or foreign returns ErrNotFound", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`SELECT wm\.role, c\.type`).
			WithArgs("ws-1", "ch-other", "user-1").
			WillReturnError(pgx.ErrNoRows)
		_, err := storage.NewPGXWebhookStore(mock).ResolveActor(context.Background(),
			domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-other"}, "user-1")
		if !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("got %v, want ErrNotFound", err)
		}
		checkExpectations(t, mock)
	})
}

func TestPGXWebhookStore_CRUDAndConsent(t *testing.T) {
	now := time.Now().UTC()
	target := domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}

	t.Run("create and audit", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectQuery(`WITH existing_count AS`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1",
				"incoming", "CI", "", "", []string{},
				"hash-1", "", "hint-abcd", "not_required", "user-1", domain.MaxWebhooksPerConversation).
			WillReturnRows(pgxmock.NewRows(webhookPublicCols()).AddRow(webhookPublicRow("wh-1", "ws-1", "ch-1", "", "incoming", now)...))
		mock.ExpectExec(`INSERT INTO chat\.webhook_audit_logs`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", pgxmock.AnyArg(), "created", pgxmock.AnyArg()).
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()

		hook, err := storage.NewPGXWebhookStore(mock).CreateWebhook(context.Background(), storage.CreateWebhookRecord{
			ID: "wh-1", Target: target, Direction: domain.WebhookDirectionIncoming,
			Name: "CI", CredentialHash: "hash-1", CredentialHint: "hint-abcd",
			ConsentStatus: domain.WebhookConsentNotRequired, CreatedBy: "user-1",
		})
		if err != nil || hook.ID != "wh-1" {
			t.Fatalf("CreateWebhook: %+v %v", hook, err)
		}
		checkExpectations(t, mock)
	})

	t.Run("cap reached returns ErrConflict", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectQuery(`WITH existing_count AS`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1",
				"incoming", "CI", "", "", []string{},
				"h", "", "hint", "not_required", "user-1", domain.MaxWebhooksPerConversation).
			WillReturnError(pgx.ErrNoRows)
		mock.ExpectRollback()
		_, err := storage.NewPGXWebhookStore(mock).CreateWebhook(context.Background(), storage.CreateWebhookRecord{
			ID: "wh-1", Target: target, Direction: domain.WebhookDirectionIncoming, Name: "CI",
			CredentialHash: "h", CredentialHint: "hint", ConsentStatus: domain.WebhookConsentNotRequired, CreatedBy: "user-1",
		})
		if !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("got %v, want ErrConflict", err)
		}
		checkExpectations(t, mock)
	})

	t.Run("list by conversation", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`SELECT`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg()).
			WillReturnRows(pgxmock.NewRows(webhookPublicCols()).AddRow(webhookPublicRow("wh-1", "ws-1", "ch-1", "", "outgoing", now)...))
		hooks, err := storage.NewPGXWebhookStore(mock).ListByConversation(context.Background(), target)
		if err != nil || len(hooks) != 1 {
			t.Fatalf("ListByConversation: %v %+v", err, hooks)
		}
		checkExpectations(t, mock)
	})

	t.Run("rotate secret", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectQuery(`UPDATE chat\.conversation_webhooks`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", "newhash", "", "nchat_whk_zzzz…").
			WillReturnRows(pgxmock.NewRows(webhookPublicCols()).AddRow(webhookPublicRow("wh-1", "ws-1", "ch-1", "", "incoming", now)...))
		mock.ExpectExec(`INSERT INTO chat\.webhook_audit_logs`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", pgxmock.AnyArg(), "secret_rotated", pgxmock.AnyArg()).
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()

		_, err := storage.NewPGXWebhookStore(mock).RotateSecret(context.Background(), target, "wh-1", "user-1", "newhash", "", "nchat_whk_zzzz…")
		if err != nil {
			t.Fatal(err)
		}
		checkExpectations(t, mock)
	})

	t.Run("update consent", func(t *testing.T) {
		dmTarget := domain.WebhookTarget{WorkspaceID: "ws-1", DMConversationID: "dm-1"}
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectQuery(`UPDATE chat\.conversation_webhooks`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", "approved", "user-2").
			WillReturnRows(pgxmock.NewRows(webhookPublicCols()).AddRow(webhookPublicRow("wh-1", "ws-1", "", "dm-1", "outgoing", now)...))
		mock.ExpectExec(`INSERT INTO chat\.webhook_audit_logs`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", pgxmock.AnyArg(), "consent_approved", "{}").
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()

		if _, err := storage.NewPGXWebhookStore(mock).UpdateConsent(context.Background(), dmTarget, "wh-1", "user-2", domain.WebhookConsentApproved); err != nil {
			t.Fatal(err)
		}
		checkExpectations(t, mock)
	})

	t.Run("delete", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectExec(`DELETE FROM chat\.conversation_webhooks`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1").
			WillReturnResult(pgxmock.NewResult("DELETE", 1))
		mock.ExpectExec(`INSERT INTO chat\.webhook_audit_logs`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", pgxmock.AnyArg(), "deleted", "{}").
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()
		if err := storage.NewPGXWebhookStore(mock).DeleteWebhook(context.Background(), target, "wh-1", "user-1"); err != nil {
			t.Fatal(err)
		}
		checkExpectations(t, mock)
	})
}

func TestPGXWebhookStore_CreateIncomingMessageAndReplay(t *testing.T) {
	now := time.Now().UTC()
	input := storage.CreateIncomingMessageInput{
		WebhookID: "wh-1", WorkspaceID: "ws-1", ChannelID: "ch-1",
		IntegrationName: "DeployBot", IntegrationAvatarURL: "https://cdn.example.com/bot.png",
		BodyText: "deployed", ExternalID: "dep-1", Metadata: map[string]string{"env": "prod"},
	}

	t.Run("fresh delivery", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`FROM chat\.webhook_incoming_deliveries`).
			WithArgs("wh-1", "dep-1").
			WillReturnError(pgx.ErrNoRows)
		mock.ExpectBegin()
		mock.ExpectQuery(`INSERT INTO chat\.messages`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", "deployed").
			WillReturnRows(pgxmock.NewRows(messageCols()).AddRow(messageRow("msg-1", "ws-1", "ch-1", "", now)...))
		mock.ExpectExec(`INSERT INTO chat\.message_webhook_origins`).
			WithArgs("msg-1", "ws-1", "wh-1", "DeployBot", "https://cdn.example.com/bot.png", "dep-1", `{"env":"prod"}`).
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectExec(`INSERT INTO chat\.webhook_incoming_deliveries`).
			WithArgs("wh-1", "dep-1", "msg-1").
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()

		res, err := storage.NewPGXWebhookStore(mock).CreateIncomingMessage(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if res.Replayed || !res.Message.IsIntegration || res.Message.SenderDisplayName != "DeployBot" {
			t.Fatalf("unexpected incoming result: %+v", res)
		}
		checkExpectations(t, mock)
	})

	t.Run("idempotent replay", func(t *testing.T) {
		mock := newMock(t)
		row := append(messageRow("msg-1", "ws-1", "ch-1", "", now),
			"DeployBot", "", "https://cdn.example.com/bot.png", true, false)
		row = append(row, emptyQuoteRow()...)
		mock.ExpectQuery(`FROM chat\.webhook_incoming_deliveries`).
			WithArgs("wh-1", "dep-1").
			WillReturnRows(pgxmock.NewRows(listMessageWithQuoteCols()).AddRow(row...))

		res, err := storage.NewPGXWebhookStore(mock).CreateIncomingMessage(context.Background(), input)
		if err != nil || !res.Replayed || !res.Message.IsIntegration {
			t.Fatalf("expected replay, got %+v %v", res, err)
		}
		checkExpectations(t, mock)
	})
}

func TestPGXWebhookStore_OutboxEnqueueClaimAndOutcome(t *testing.T) {
	now := time.Now().UTC()

	t.Run("enqueue", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectExec(`INSERT INTO chat\.webhook_outbox_events`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "evt_1", "message.created", pgxmock.AnyArg(), pgxmock.AnyArg(), domain.WebhookMaxAttempts).
			WillReturnResult(pgxmock.NewResult("INSERT", 2))
		n, err := storage.NewPGXWebhookStore(mock).EnqueueEvent(context.Background(), storage.EnqueueWebhookEventInput{
			EventID: "evt_1", WorkspaceID: "ws-1", ChannelID: "ch-1",
			EventType: domain.WebhookEventMessageCreated, OriginMessageID: "msg-1",
			Envelope: domain.WebhookEnvelope{ID: "evt_1", Type: domain.WebhookEventMessageCreated, Version: "1", OccurredAt: now},
		})
		if err != nil || n != 2 {
			t.Fatalf("EnqueueEvent: %d %v", n, err)
		}
		checkExpectations(t, mock)
	})

	t.Run("claim due", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectQuery(`WITH due AS`).
			WithArgs(10).
			WillReturnRows(pgxmock.NewRows([]string{
				"id", "event_id", "webhook_id", "workspace_id", "event_type",
				"target_url", "signing_key_envelope", "payload_json",
				"attempt_count", "max_attempts", "created_at",
			}).AddRow("ob-1", "evt_1", "wh-1", "ws-1", "message.created", "https://hooks.example.com/1", "env", []byte(`{}`), 0, 5, now))
		tasks, err := storage.NewPGXWebhookStore(mock).ClaimDueOutboxEvents(context.Background(), 10)
		if err != nil || len(tasks) != 1 || tasks[0].OutboxID != "ob-1" {
			t.Fatalf("ClaimDueOutboxEvents: %v %+v", err, tasks)
		}
		checkExpectations(t, mock)
	})

	t.Run("outcome auto disables on threshold", func(t *testing.T) {
		mock := newMock(t)
		status := 503
		mock.ExpectBegin()
		mock.ExpectExec(`UPDATE chat\.webhook_outbox_events`).
			WithArgs("ob-1", "dead_letter", 5, pgxmock.AnyArg(), &status, "http_503", 120, pgxmock.AnyArg()).
			WillReturnResult(pgxmock.NewResult("UPDATE", 1))
		mock.ExpectQuery(`UPDATE chat\.conversation_webhooks`).
			WithArgs("wh-1", &status, "http_503", pgxmock.AnyArg(), false, domain.WebhookAutoDisableFailures).
			WillReturnRows(pgxmock.NewRows([]string{"auto_disabled"}).AddRow(true))
		mock.ExpectExec(`INSERT INTO chat\.webhook_audit_logs`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1", pgxmock.AnyArg(), "auto_disabled", pgxmock.AnyArg()).
			WillReturnResult(pgxmock.NewResult("INSERT", 1))
		mock.ExpectCommit()

		autoDisabled, err := storage.NewPGXWebhookStore(mock).RecordOutboxDeliveryOutcome(context.Background(), storage.OutboxDeliveryOutcome{
			OutboxID: "ob-1", WebhookID: "wh-1", WorkspaceID: "ws-1",
			Target: domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"},
			Status: "dead_letter", AttemptCount: 5, StatusCode: &status, ErrorText: "http_503", LatencyMs: 120,
		})
		if err != nil || !autoDisabled {
			t.Fatalf("expected autoDisabled=true, got %v %v", autoDisabled, err)
		}
		checkExpectations(t, mock)
	})

	t.Run("check violation maps to ErrInvalidInput", func(t *testing.T) {
		mock := newMock(t)
		mock.ExpectBegin()
		mock.ExpectQuery(`WITH existing_count AS`).
			WithArgs("ws-1", pgxmock.AnyArg(), pgxmock.AnyArg(), "wh-1",
				"incoming", "CI", "", "", []string{},
				"h", "", "hint", "not_required", "user-1", domain.MaxWebhooksPerConversation).
			WillReturnError(&pgconn.PgError{Code: "23514"})
		mock.ExpectRollback()
		_, err := storage.NewPGXWebhookStore(mock).CreateWebhook(context.Background(), storage.CreateWebhookRecord{
			ID: "wh-1", Target: domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"},
			Direction: domain.WebhookDirectionIncoming, Name: "CI",
			CredentialHash: "h", CredentialHint: "hint", ConsentStatus: domain.WebhookConsentNotRequired, CreatedBy: "user-1",
		})
		if !errors.Is(err, domain.ErrInvalidInput) {
			t.Fatalf("got %v, want ErrInvalidInput", err)
		}
		checkExpectations(t, mock)
	})
}
