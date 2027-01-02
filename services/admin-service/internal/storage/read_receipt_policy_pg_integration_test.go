package storage_test

import (
	"context"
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

	// While exposures are collected (chat/000089), no wider than people were told,
	// whatever this service is configured with; narrowing is always possible.
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const gate = `UPDATE chat.exposure_gate SET is_open = $1, recovery_pending = false, approval_ref = '#test', writer_releases = 'test', database_oid = 1, system_identifier = 1`
	save := func(mode readreceiptpolicy.Mode, names bool, want error) {
		t.Helper()
		before, marked := stored(), mark()
		policy := readreceiptpolicy.Policy{Mode: mode, ReaderNames: names}
		_, err := policies.UpdateReadReceipts(ctx, manager, fixture.workspaceID, policy)
		if !errors.Is(err, want) {
			t.Fatalf("%+v: %v, want %v", policy, err, want)
		}
		if want != nil && (stored() != before || mark() != marked) {
			t.Fatalf("%+v: a refused change was stored", policy)
		}
	}
	save(readreceiptpolicy.Direct, false, nil)
	exec(gate, true)
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), gate, false) })
	refusals := countAuditResults(t, pool, domain.AuditActionPolicyReadReceipts, "denied")
	save(readreceiptpolicy.DirectAndGroups, false, domain.ErrReadReceiptNoticeRequired)
	if _, err := policies.UpdateReadReceipts(ctx, auditor, fixture.workspaceID, wide); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("an auditor while the gate is open: %v", err)
	}
	if got := countAuditResults(t, pool, domain.AuditActionPolicyReadReceipts, "denied"); got != refusals+2 {
		t.Fatalf("%d refusals recorded, want %d", got, refusals+2)
	}
	exec(`INSERT INTO auth.admin_audit_events(action,resource,result,metadata) SELECT 'admin.policy.read_receipts.notice', 'admin.workspace:' || $1, 'success',
		jsonb_build_object('workspace_id', $1::text, 'notice_version', 'v1', 'mode', 'direct_and_groups', 'reader_names', 'false',
		'published_at', now() - interval '8 days', 'channel', 'c', 'responsible_user_id', 'u')`, fixture.workspaceID)
	save(readreceiptpolicy.DirectAndGroups, false, nil)
	save(readreceiptpolicy.DirectAndGroups, true, domain.ErrReadReceiptNoticeRequired)
	save(readreceiptpolicy.Direct, true, nil)
	save(readreceiptpolicy.Disabled, false, nil)
	save(readreceiptpolicy.DirectGroupsAndChannels, false, domain.ErrReadReceiptNoticeRequired)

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
