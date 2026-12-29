package storage_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1367: the scheduled-message store against a real PostgreSQL.

const (
	smWS      = "e7000000-0000-4000-8000-000000000001"
	smAuthor  = "e7000000-0000-4000-8000-00000000000a"
	smOther   = "e7000000-0000-4000-8000-00000000000b"
	smChannel = "e7000000-0000-4000-8000-000000000020"
)

func scheduledPostgres(t *testing.T) (*pgxpool.Pool, context.Context) {
	t.Helper()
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
	var name string
	if err := pool.QueryRow(ctx, `SELECT current_database()`).Scan(&name); err != nil {
		t.Fatalf("read current database: %v", err)
	}
	if !strings.HasSuffix(name, "_test") {
		t.Fatalf("refusing destructive test against non-test database %q", name)
	}
	if _, err := pool.Exec(ctx, `DROP SCHEMA IF EXISTS chat CASCADE; DROP SCHEMA IF EXISTS files CASCADE`); err != nil {
		t.Fatalf("reset chat schema: %v", err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `DROP SCHEMA IF EXISTS chat CASCADE; DROP SCHEMA IF EXISTS files CASCADE`); err != nil {
			t.Errorf("cleanup chat schema: %v", err)
		}
	})
	if _, err := pool.Exec(ctx, `
		CREATE SCHEMA IF NOT EXISTS auth;
		CREATE TABLE IF NOT EXISTS auth.users (
			id UUID PRIMARY KEY, email TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'active', deleted_at TIMESTAMPTZ)`); err != nil {
		t.Fatalf("prepare auth schema: %v", err)
	}
	if _, err := pool.Exec(ctx, readAllChatUpMigrations(t)); err != nil {
		t.Fatalf("apply chat migrations: %v", err)
	}
	// Only what chat-service reads of file-service's table.
	if _, err := pool.Exec(ctx, `
		CREATE SCHEMA files;
		CREATE TABLE files.attachments (
			id UUID PRIMARY KEY, workspace_id UUID NOT NULL, uploader_id UUID NOT NULL, destination_kind TEXT NOT NULL,
			channel_id UUID, conversation_id UUID, original_filename TEXT NOT NULL,
			declared_mime TEXT NOT NULL DEFAULT 'image/png', detected_mime TEXT, size_bytes BIGINT NOT NULL DEFAULT 10,
			status TEXT NOT NULL, preview_status TEXT NOT NULL DEFAULT 'pending', audio_kind TEXT,
			declared_duration_ms BIGINT, deleted_at TIMESTAMPTZ, draft_expires_at TIMESTAMPTZ,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`); err != nil {
		t.Fatalf("prepare files schema: %v", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `INSERT INTO chat.workspaces (id, slug, name) VALUES ($1, 'scheduled', 'S')`, smWS); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO chat.channels (id, workspace_id, slug, display_name, type, is_general, status)
		VALUES ($1, $2, 'geral', 'Geral', 'public', true, 'active')`, smChannel, smWS); err != nil {
		t.Fatalf("seed channel: %v", err)
	}
	if _, err := tx.Exec(ctx, `ALTER TABLE auth.users
		ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '',
		ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '',
		ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
		ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
		ADD COLUMN IF NOT EXISTS full_name TEXT,
		ADD COLUMN IF NOT EXISTS avatar_url TEXT`); err != nil {
		t.Fatalf("align auth.users: %v", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO auth.users (id, email, display_name, status) VALUES
		($1, 'sched-author@e.test', 'Autor', 'active'), ($2, 'sched-other@e.test', 'Outra', 'suspended')
		ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, deleted_at = NULL`, smAuthor, smOther); err != nil {
		t.Fatalf("seed users: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	return pool, ctx
}

func scheduleOne(t *testing.T, ctx context.Context, store *storage.PGXScheduledMessageStore, sender string, sendAt time.Time) domain.ScheduledMessage {
	t.Helper()
	m, err := store.CreateScheduled(ctx, storage.CreateScheduledInput{
		WorkspaceID: smWS, SenderID: sender, TargetType: domain.ScheduledTargetChannel, TargetID: smChannel,
		BodyText: "bom dia", BodyFormat: "v3", Priority: domain.MessagePriorityStandard,
		SendAt: sendAt, MaxPending: 3,
	})
	if err != nil {
		t.Fatalf("create scheduled: %v", err)
	}
	return m
}

func TestScheduledStorePostgreSQL_IsPrivateToItsAuthor(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	mine := scheduleOne(t, ctx, store, smAuthor, time.Now().Add(time.Hour))

	list, err := store.ListScheduled(ctx, smWS, smOther, domain.ScheduledTargetChannel, smChannel)
	if err != nil || len(list) != 0 {
		t.Fatalf("someone else lists %d (%v), want none", len(list), err)
	}
	if _, err := store.GetScheduled(ctx, mine.ID, smOther); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("someone else reads it: %v", err)
	}
	if err := store.DeleteScheduled(ctx, mine.ID, smOther); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("someone else cancels it: %v", err)
	}
	if _, err := store.ClaimScheduledNow(ctx, mine.ID, smOther, time.Minute); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("someone else sends it: %v", err)
	}
	list, err = store.ListScheduled(ctx, smWS, smAuthor, domain.ScheduledTargetChannel, smChannel)
	if err != nil || len(list) != 1 || list[0].Status != domain.ScheduledStatusScheduled {
		t.Fatalf("author lists %+v (%v)", list, err)
	}
}

func TestScheduledStorePostgreSQL_CapsPendingPerAuthor(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	for range 3 {
		scheduleOne(t, ctx, store, smAuthor, time.Now().Add(time.Hour))
	}
	_, err := store.CreateScheduled(ctx, storage.CreateScheduledInput{
		WorkspaceID: smWS, SenderID: smAuthor, TargetType: domain.ScheduledTargetChannel, TargetID: smChannel,
		BodyText: "x", BodyFormat: "v3", Priority: domain.MessagePriorityStandard,
		SendAt: time.Now().Add(time.Hour), MaxPending: 3,
	})
	if !errors.Is(err, domain.ErrScheduledLimit) {
		t.Fatalf("fourth create: %v, want ErrScheduledLimit", err)
	}
	scheduleOne(t, ctx, store, smOther, time.Now().Add(time.Hour)) // the cap is per author
}

func TestScheduledStorePostgreSQL_ClaimsDueRowsOnce(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	due := map[string]bool{}
	for range 3 {
		due[scheduleOne(t, ctx, store, smAuthor, time.Now().Add(-time.Second)).ID] = true
	}
	scheduleOne(t, ctx, store, smOther, time.Now().Add(time.Hour)) // not due

	var mu sync.Mutex
	claimed := map[string]int{}
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() {
			rows, err := store.ClaimDueScheduled(ctx, 2, time.Minute)
			if err != nil {
				t.Errorf("claim: %v", err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			for _, r := range rows {
				claimed[r.ID]++
				if r.Status != domain.ScheduledStatusSending || r.Attempts != 1 {
					t.Errorf("claimed row %+v", r)
				}
			}
		})
	}
	wg.Wait()
	if len(claimed) != len(due) {
		t.Fatalf("claimed %v, want exactly the due rows %v", claimed, due)
	}
	for id, n := range claimed {
		if !due[id] || n != 1 {
			t.Fatalf("row %s claimed %d times (due=%v)", id, n, due[id])
		}
	}
	if rows, _ := store.ClaimDueScheduled(ctx, 10, time.Minute); len(rows) != 0 {
		t.Fatalf("leased rows claimed again: %d", len(rows))
	}
}

func TestScheduledStorePostgreSQL_HeldRowIsLockedUntilItsLeaseRunsOut(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	m := scheduleOne(t, ctx, store, smAuthor, time.Now().Add(-time.Second))
	if _, err := store.ClaimDueScheduled(ctx, 1, time.Minute); err != nil {
		t.Fatal(err)
	}
	upd := storage.UpdateScheduledInput{ID: m.ID, SenderID: smAuthor, BodyText: "novo", BodyFormat: "v3",
		Priority: domain.MessagePriorityStandard, SendAt: time.Now().Add(time.Hour)}
	if _, err := store.UpdateScheduled(ctx, upd); !errors.Is(err, domain.ErrScheduledSending) {
		t.Fatalf("edit while sending: %v", err)
	}
	if err := store.DeleteScheduled(ctx, m.ID, smAuthor); !errors.Is(err, domain.ErrScheduledSending) {
		t.Fatalf("cancel while sending: %v", err)
	}

	// The replica died: its lease ran out, so the row is the author's again.
	if _, err := pool.Exec(ctx, `UPDATE chat.scheduled_messages SET lease_until = now() - interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	got, err := store.GetScheduled(ctx, m.ID, smAuthor)
	if err != nil || got.Status != domain.ScheduledStatusScheduled {
		t.Fatalf("expired lease reads %+v (%v), want scheduled", got, err)
	}
	if rows, _ := store.ClaimDueScheduled(ctx, 1, time.Minute); len(rows) != 1 || rows[0].Attempts != 2 {
		t.Fatalf("expired lease not reclaimed: %+v", rows)
	}
}

func TestScheduledStorePostgreSQL_FailedRowIsRetriedByEditing(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	m := scheduleOne(t, ctx, store, smAuthor, time.Now().Add(-time.Second))
	claimed, err := store.ClaimDueScheduled(ctx, 1, time.Minute)
	if err != nil || len(claimed) != 1 {
		t.Fatalf("claim %v %v", claimed, err)
	}
	if err := store.FailScheduled(ctx, m.ID, claimed[0].ClaimID, domain.ScheduledFailureNoAccess); err != nil {
		t.Fatal(err)
	}
	got, _ := store.GetScheduled(ctx, m.ID, smAuthor)
	if got.Status != domain.ScheduledStatusFailed || got.FailureReason != domain.ScheduledFailureNoAccess {
		t.Fatalf("failed row %+v", got)
	}
	if rows, _ := store.ClaimDueScheduled(ctx, 10, time.Minute); len(rows) != 0 {
		t.Fatal("a failed row was claimed")
	}
	at := time.Now().Add(2 * time.Hour).UTC().Truncate(time.Second)
	got, err = store.UpdateScheduled(ctx, storage.UpdateScheduledInput{ID: m.ID, SenderID: smAuthor,
		BodyText: "de novo", BodyFormat: "v3", Priority: domain.MessagePriorityImportant, SendAt: at})
	if err != nil {
		t.Fatal(err)
	}
	want := domain.ScheduledMessage{Status: domain.ScheduledStatusScheduled, BodyText: "de novo", SendAt: at}
	if !sameScheduledState(got, want) {
		t.Fatalf("rescheduled %+v, want %+v", got, want)
	}
	if _, err := pool.Exec(ctx, `UPDATE chat.scheduled_messages SET send_at = now() - interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	again, _ := store.ClaimDueScheduled(ctx, 1, time.Minute)
	if len(again) != 1 {
		t.Fatal("rescheduled row not claimed")
	}
	if err := store.CompleteScheduled(ctx, m.ID, again[0].ClaimID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.GetScheduled(ctx, m.ID, smAuthor); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("completed row still there: %v", err)
	}
}

// sameScheduledState compares what an author sees of a row: its state, text,
// time, failure and retry count.
func sameScheduledState(got, want domain.ScheduledMessage) bool {
	return got.Status == want.Status && got.FailureReason == want.FailureReason &&
		got.BodyText == want.BodyText && got.SendAt.Equal(want.SendAt) && got.Attempts == want.Attempts
}

// A send that outlived its lease must not settle a row its author edited, nor
// one a later claim holds; and a suspended author's account reads inactive.
func TestScheduledStorePostgreSQL_OnlyTheCurrentClaimSettlesARow(t *testing.T) {
	pool, ctx := scheduledPostgres(t)
	store := storage.NewPGXScheduledMessageStore(pool)
	m := scheduleOne(t, ctx, store, smAuthor, time.Now().Add(-time.Second))
	first, _ := store.ClaimDueScheduled(ctx, 1, time.Minute)
	if len(first) != 1 || first[0].ClaimID == "" {
		t.Fatalf("claim %+v", first)
	}
	if _, err := pool.Exec(ctx, `UPDATE chat.scheduled_messages SET lease_until = now() - interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	if live, err := store.RenewScheduled(ctx, m.ID, first[0].ClaimID, time.Minute); err != nil || live {
		t.Fatalf("expired claim renewed: %v %v", live, err)
	}
	second, _ := store.ClaimDueScheduled(ctx, 1, time.Minute)
	if len(second) != 1 || second[0].ClaimID == first[0].ClaimID {
		t.Fatalf("reclaim %+v", second)
	}
	if err := store.CompleteScheduled(ctx, m.ID, first[0].ClaimID); err != nil {
		t.Fatal(err)
	}
	if err := store.FailScheduled(ctx, m.ID, first[0].ClaimID, domain.ScheduledFailureInvalid); err != nil {
		t.Fatal(err)
	}
	got, err := store.GetScheduled(ctx, m.ID, smAuthor)
	if err != nil || got.Status != domain.ScheduledStatusSending {
		t.Fatalf("the stale claim settled the row: %+v (%v)", got, err)
	}
	if live, _ := store.RenewScheduled(ctx, m.ID, second[0].ClaimID, time.Minute); !live {
		t.Fatal("the current claim could not renew")
	}
	if ok, _ := store.SenderActive(ctx, smAuthor); !ok {
		t.Fatal("active author reads inactive")
	}
	if ok, _ := store.SenderActive(ctx, smOther); ok {
		t.Fatal("suspended author reads active")
	}
}
