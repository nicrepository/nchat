package storage_test

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/nicrepository/nchat/services/auth-service/internal/storage"
)

// Issue #1362: a What's New edition is shown once per person. Gated on
// AUTH_TEST_DATABASE_URL like the other storage integration tests.

func TestPGXUserStore_ClaimWhatsNew_OncePerEditionAndNeverBack(t *testing.T) {
	pool := connectAuthTestDB(t)
	applyAuthMigrations(t, pool)
	store := storage.NewPGXUserStore(pool)
	userID := insertActiveUser(t, pool, "whats-new@example.com")

	for _, step := range []struct {
		seq  int
		want bool
	}{
		{1, true},  // first device to open after the release
		{1, false}, // any other device, any time after
		{3, true},  // a later release
		{2, false}, // an older bundle never brings an edition back
		{3, false},
	} {
		got, err := store.ClaimWhatsNew(context.Background(), userID, step.seq)
		if err != nil {
			t.Fatalf("claim %d: %v", step.seq, err)
		}
		if got != step.want {
			t.Fatalf("claim %d = %v, want %v", step.seq, got, step.want)
		}
	}
}

func TestPGXUserStore_ClaimWhatsNew_ConcurrentDevicesSeeOneWinner(t *testing.T) {
	pool := connectAuthTestDB(t)
	applyAuthMigrations(t, pool)
	store := storage.NewPGXUserStore(pool)
	userID := insertActiveUser(t, pool, "two-devices@example.com")

	const devices = 8
	var winners atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range devices {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			shown, err := store.ClaimWhatsNew(context.Background(), userID, 1)
			if err != nil {
				t.Errorf("claim: %v", err)
				return
			}
			if shown {
				winners.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if got := winners.Load(); got != 1 {
		t.Fatalf("%d devices were told to show the edition, want exactly 1", got)
	}
}

func TestPGXUserStore_ClaimWhatsNew_IgnoresInactiveAndUnknownUsers(t *testing.T) {
	pool := connectAuthTestDB(t)
	applyAuthMigrations(t, pool)
	store := storage.NewPGXUserStore(pool)
	suspended := insertActiveUser(t, pool, "suspended@example.com")
	if _, err := pool.Exec(context.Background(), `UPDATE auth.users SET status = 'suspended' WHERE id = $1`, suspended); err != nil {
		t.Fatalf("suspend: %v", err)
	}

	for _, userID := range []string{suspended, "00000000-0000-4000-8000-00000000dead"} {
		shown, err := store.ClaimWhatsNew(context.Background(), userID, 1)
		if err != nil {
			t.Fatalf("claim %s: %v", userID, err)
		}
		if shown {
			t.Fatalf("claim for %s answered show", userID)
		}
	}
}
