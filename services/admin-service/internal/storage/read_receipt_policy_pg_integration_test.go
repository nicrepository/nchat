package storage_test

import (
	"errors"
	"log/slog"
	"testing"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/admin-service/internal/domain"
	"github.com/nicrepository/nchat/services/admin-service/internal/service"
	"github.com/nicrepository/nchat/services/admin-service/internal/storage"
)

// The read receipt policy (issue #1226) on the real schema: what is stored, who
// may store it at the moment of the write, what the trail keeps, and the access
// mark the database replaces with it.
func TestReadReceiptPolicyPostgreSQL(t *testing.T) {
	pool := connectAdminTestDB(t)
	fixture := seedDirectory(t, pool)
	router := authzRouter(t, pool)
	ctx := t.Context()

	actor := func(email, role string) service.Actor {
		userID := grantAdmin(t, pool, email, role)
		establishAdmin(t, router, pool, userID)
		var sessionID string
		if err := pool.QueryRow(ctx, `SELECT id::text FROM auth.admin_sessions WHERE user_id = $1::uuid`, userID).Scan(&sessionID); err != nil {
			t.Fatal(err)
		}
		return service.Actor{UserID: userID, SessionID: sessionID, CorrelationID: "req-" + role}
	}
	manager, auditor := actor("manager@example.test", "platform-superuser"), actor("auditor@example.test", "platform-auditor")
	policies := service.NewPolicyService(storage.NewPGXPolicyStore(pool), service.NewAuditService(storage.NewPGXAdminStore(pool), slog.New(slog.DiscardHandler)))
	stored := func() readreceiptpolicy.Policy {
		t.Helper()
		page, err := policies.ListReadReceipts(ctx, domain.Cursor{}, 25)
		for _, item := range page.Items {
			if item.Workspace.ID == fixture.workspaceID {
				return item.Policy
			}
		}
		t.Fatalf("page = %+v (%v)", page, err)
		return readreceiptpolicy.Policy{}
	}
	mark := func() (value string) {
		t.Helper()
		if err := pool.QueryRow(ctx, `SELECT mark::text FROM chat.access_marks WHERE scope_id = $1::uuid`, fixture.workspaceID).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}

	if got := stored(); got != (readreceiptpolicy.Policy{Mode: readreceiptpolicy.Disabled}) {
		t.Fatalf("a new workspace starts at %+v", got)
	}
	initial := mark()
	wide := readreceiptpolicy.Policy{Mode: readreceiptpolicy.DirectGroupsAndChannels, ReaderNames: true}
	if _, err := policies.UpdateReadReceipts(ctx, auditor, fixture.workspaceID, wide); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("an auditor: %v", err)
	}
	if _, err := policies.UpdateReadReceipts(ctx, service.Actor{UserID: fixture.owner, SessionID: manager.SessionID}, fixture.workspaceID, wide); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("a workspace owner on somebody's session: %v", err)
	}
	if stored().Mode != readreceiptpolicy.Disabled || mark() != initial {
		t.Fatal("a refused change was stored")
	}
	if _, err := policies.UpdateReadReceipts(ctx, manager, userB, wide); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("no such workspace: %v", err)
	}

	for _, mode := range readreceiptpolicy.Modes {
		for _, names := range []bool{true, false} {
			want, before := readreceiptpolicy.Policy{Mode: mode, ReaderNames: names}, mark()
			updated, err := policies.UpdateReadReceipts(ctx, manager, fixture.workspaceID, want)
			if err != nil || updated.Policy != want || stored() != want {
				t.Fatalf("%+v: updated = %+v (%v)", want, updated, err)
			}
			if mark() == before {
				t.Fatalf("%+v: earlier access contexts are still valid", want)
			}
			// Saving the same policy again changes nothing for anybody.
			before = mark()
			if _, err := policies.UpdateReadReceipts(ctx, manager, fixture.workspaceID, want); err != nil || mark() != before {
				t.Fatalf("%+v again: %v", want, err)
			}
		}
	}

	var recorded int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM auth.admin_audit_events
		WHERE action = $1 AND actor_user_id = $2::uuid AND result = 'success'
		  AND metadata->>'from_mode' = 'disabled' AND metadata->>'to_mode' = 'direct'
		  AND metadata->>'from_reader_names' = 'false' AND metadata->>'to_reader_names' = 'true'`,
		domain.AuditActionPolicyReadReceipts, manager.UserID).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("the change from disabled to direct was recorded %d times (%v)", recorded, err)
	}
	if denied := countAuditResults(t, pool, domain.AuditActionPolicyReadReceipts, "denied"); denied == 0 {
		t.Fatal("the refusals left no trail")
	}
}
