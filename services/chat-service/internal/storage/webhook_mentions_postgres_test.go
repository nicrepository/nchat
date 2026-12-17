package storage_test

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// TestPGXWebhookStore_IncomingMentionsPostgreSQL verifies end-to-end mention
// validation, label rewriting, @all permission gating, cap enforcement,
// notification_outbox emission, and idempotent replay isolation against real PostgreSQL.
func TestPGXWebhookStore_IncomingMentionsPostgreSQL(t *testing.T) {
	dsn := os.Getenv("CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("CHAT_TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect test database: %v", err)
	}
	t.Cleanup(pool.Close)

	var databaseName string
	if err := pool.QueryRow(ctx, `SELECT current_database()`).Scan(&databaseName); err != nil {
		t.Fatalf("read current database: %v", err)
	}
	if !strings.HasSuffix(databaseName, "_test") {
		t.Fatalf("refusing destructive test against non-test database %q", databaseName)
	}
	if _, err := pool.Exec(ctx, `DROP SCHEMA IF EXISTS chat CASCADE`); err != nil {
		t.Fatalf("reset chat schema: %v", err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP SCHEMA IF EXISTS chat CASCADE`) })
	if _, err := pool.Exec(ctx, `
		CREATE SCHEMA IF NOT EXISTS auth;
		CREATE TABLE IF NOT EXISTS auth.users (
			id UUID PRIMARY KEY,
			email TEXT NOT NULL DEFAULT '',
			display_name TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'active',
			deleted_at TIMESTAMPTZ
		)`); err != nil {
		t.Fatalf("prepare auth schema: %v", err)
	}
	if _, err := pool.Exec(ctx, readAllChatUpMigrations(t)); err != nil {
		t.Fatalf("apply chat migrations: %v", err)
	}

	const (
		wsID     = "a1000000-0000-4000-8000-000000000001"
		chID     = "a1000000-0000-4000-8000-0000000000b0"
		adminID  = "a1000000-0000-4000-8000-00000000000a"
		outsider = "a1000000-0000-4000-8000-0000000000ff"
	)

	memberIDs := make([]string, 12)
	for i := range memberIDs {
		memberIDs[i] = fmt.Sprintf("a1000000-0000-4000-8000-%012d", i+10)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO auth.users (id, email, display_name, status) VALUES
		($1::uuid, 'admin@test.local', 'Admin', 'active'),
		($2::uuid, 'outsider@test.local', 'Outsider', 'active')`, adminID, outsider); err != nil {
		t.Fatalf("insert base users: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO chat.workspaces (id, slug, name, status) VALUES ($1::uuid, 'wh-mentions', 'WH', 'active');
		INSERT INTO chat.workspace_members (workspace_id, user_id, role, status) VALUES
		($1::uuid, $2::uuid, 'owner', 'active'),
		($1::uuid, $3::uuid, 'member', 'active');
		INSERT INTO chat.channels (id, workspace_id, slug, display_name, type, is_general, created_by, status) VALUES
		($4::uuid, $1::uuid, 'alerts', 'Alerts', 'public', false, $2::uuid, 'active');
		INSERT INTO chat.channel_members (channel_id, user_id, role) VALUES ($4::uuid, $2::uuid, 'moderator')`,
		wsID, adminID, outsider, chID); err != nil {
		t.Fatalf("seed workspace/channel: %v", err)
	}
	for i, id := range memberIDs {
		if _, err := pool.Exec(ctx, `
			INSERT INTO auth.users (id, email, display_name, status) VALUES ($1::uuid, $2, $3, 'active');
			INSERT INTO chat.workspace_members (workspace_id, user_id, role, status) VALUES ($4::uuid, $1::uuid, 'member', 'active');
			INSERT INTO chat.channel_members (channel_id, user_id, role) VALUES ($5::uuid, $1::uuid, 'member')`,
			id, fmt.Sprintf("m%d@test.local", i), fmt.Sprintf("Member %02d", i), wsID, chID); err != nil {
			t.Fatalf("seed member %d: %v", i, err)
		}
	}

	store := storage.NewPGXWebhookStore(pool)
	box, err := service.NewWebhookSecretBox("MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=")
	if err != nil {
		t.Fatal(err)
	}
	whSvc := service.NewWebhookService(store, box, nil)
	incSvc := service.NewWebhookIncomingService(store, nil, nil, nil)
	scope := service.WebhookConversationScope{WorkspaceID: wsID, ChannelID: chID, ActorID: adminID}

	hookNoAll, err := whSvc.CreateWebhook(ctx, service.CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionIncoming, Name: "SupportBot",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Valid member (with spoofed label) + outsider + @all (disabled) + replay idempotency.
	text := fmt.Sprintf("Olá @[Spoofed](mention:user:%s), @[Fora](mention:user:%s) e @[all](mention:all:%s)",
		memberIDs[0], outsider, uuid.Nil.String())
	out, err := incSvc.Deliver(ctx, service.IncomingWebhookInput{
		WebhookID: hookNoAll.Webhook.Webhook.ID, PresentedSecret: hookNoAll.Secret,
		Text: text, ExternalID: "k-1",
	})
	if err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if !strings.Contains(out.Message.BodyText, "@[Member 00](mention:user:"+memberIDs[0]+")") {
		t.Fatalf("label not rewritten: %q", out.Message.BodyText)
	}
	if !strings.Contains(out.Message.BodyText, "@Fora") || !strings.Contains(out.Message.BodyText, "@all") {
		t.Fatalf("outsider or unauthorized @all not degraded: %q", out.Message.BodyText)
	}
	if len(out.Message.WebhookMentions) != 1 || out.Message.WebhookMentions[0].ID != memberIDs[0] {
		t.Fatalf("unexpected WebhookMentions: %+v", out.Message.WebhookMentions)
	}
	var outboxCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM chat.notification_outbox WHERE message_id = $1::uuid AND kind = 'mention'`, out.Message.ID).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 1 {
		t.Fatalf("outboxCount = %d, want 1", outboxCount)
	}

	// Replay must not duplicate notification_outbox rows.
	replay, err := incSvc.Deliver(ctx, service.IncomingWebhookInput{
		WebhookID: hookNoAll.Webhook.Webhook.ID, PresentedSecret: hookNoAll.Secret,
		Text: text, ExternalID: "k-1",
	})
	if err != nil || !replay.Replayed {
		t.Fatalf("replay failed: %+v %v", replay, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM chat.notification_outbox WHERE message_id = $1::uuid`, out.Message.ID).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 1 {
		t.Fatalf("replay duplicated outbox rows: %d", outboxCount)
	}

	// 2. Cap enforcement (>10 mentions).
	var capParts []string
	for _, id := range memberIDs {
		capParts = append(capParts, fmt.Sprintf("@[X](mention:user:%s)", id))
	}
	capOut, err := incSvc.Deliver(ctx, service.IncomingWebhookInput{
		WebhookID: hookNoAll.Webhook.Webhook.ID, PresentedSecret: hookNoAll.Secret,
		Text: strings.Join(capParts, " "), ExternalID: "k-cap",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM chat.notification_outbox WHERE message_id = $1::uuid`, capOut.Message.ID).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != domain.MaxWebhookMentionsPerMessage {
		t.Fatalf("cap outboxCount = %d, want %d", outboxCount, domain.MaxWebhookMentionsPerMessage)
	}

	// 3. @all with explicit permission notifies all 13 active channel members (admin + 12 members).
	hookAll, err := whSvc.CreateWebhook(ctx, service.CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionIncoming, Name: "Pager", AllowMassMentions: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	allOut, err := incSvc.Deliver(ctx, service.IncomingWebhookInput{
		WebhookID: hookAll.Webhook.Webhook.ID, PresentedSecret: hookAll.Secret,
		Text: fmt.Sprintf("Incidente @[everyone](mention:all:%s)", uuid.Nil.String()), ExternalID: "k-all",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM chat.notification_outbox WHERE message_id = $1::uuid AND kind = 'mention'`, allOut.Message.ID).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 13 {
		t.Fatalf("@all outboxCount = %d, want 13", outboxCount)
	}
}
