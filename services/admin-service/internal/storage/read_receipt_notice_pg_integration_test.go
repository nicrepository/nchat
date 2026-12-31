package storage_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// The operator's two scripts about the notice that has to precede read receipts
// (issue #1226, decision T-6), on the real schema and the real audit trail.

// runNoticeScript runs one as psql would, with its variables bound: those
// left out are empty, which is what the verification's own \set lines give.
func runNoticeScript(t *testing.T, pool *pgxpool.Pool, name string, variables map[string]string) error {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "scripts", "db", name)) //nolint:gosec // Checked-in SQL scripts.
	if err != nil {
		t.Fatal(err)
	}
	bound := map[string]string{"workspace": "", "mode": "", "reader_names": ""}
	for key, value := range variables {
		bound[key] = value
	}
	var pairs []string
	for key, value := range bound {
		pairs = append(pairs, ":'"+key+"'", "'"+strings.ReplaceAll(value, "'", "''")+"'")
	}
	var sql []string
	for line := range strings.Lines(string(body)) {
		if !strings.HasPrefix(line, `\`) && !strings.HasPrefix(line, "--") {
			sql = append(sql, line)
		}
	}
	conn, err := pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	_, err = conn.Exec(t.Context(), strings.NewReplacer(pairs...).Replace(strings.Join(sql, "")))
	if err != nil {
		_, _ = conn.Exec(t.Context(), "ROLLBACK")
	}
	return err
}

func TestReadReceiptNoticePostgreSQL(t *testing.T) {
	pool := connectAdminTestDB(t)
	fixture := seedDirectory(t, pool)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	instant := func(ago string) (at string) {
		t.Helper()
		if err := pool.QueryRow(t.Context(), `SELECT (now() - $1::text::interval)::text`, ago).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	const action = "admin.policy.read_receipts.notice"
	recorded := func() int { return countAuditResults(t, pool, action, "success") }
	notice := func(changes ...string) map[string]string {
		v := map[string]string{"workspace": "probe", "notice_version": "2027-01-v1", "mode": "direct_and_groups", "reader_names": "false",
			"published_at": instant("8 days"), "channel": "canal Geral e e-mail", "responsible_email": "Owner@example.test"}
		for i := 0; i < len(changes); i += 2 {
			v[changes[i]] = changes[i+1]
		}
		return v
	}
	verify := func(what string, covered bool, variables map[string]string) {
		t.Helper()
		err := runNoticeScript(t, pool, "verify-read-receipt-notice.sql", variables)
		if covered && err != nil || !covered && (err == nil || !strings.Contains(err.Error(), "no notice of this scope seven days old: probe")) {
			t.Fatalf("%s: covered want %v, got %v", what, covered, err)
		}
	}
	asked := func(mode, names string) map[string]string {
		return map[string]string{"workspace": "probe", "mode": mode, "reader_names": names}
	}

	for what, bad := range map[string]map[string]string{
		"not published yet": notice("published_at", instant("-1 hour")), "for ever ago": notice("published_at", "-infinity"),
		"no version": notice("notice_version", " "), "no channel": notice("channel", ""), "no scope": notice("mode", "disabled"),
		"unknown workspace": notice("workspace", "nowhere"), "nobody responsible": notice("responsible_email", "nobody@example.test"),
		"names neither on nor off": notice("reader_names", "maybe"),
	} {
		if err := runNoticeScript(t, pool, "record-read-receipt-notice.sql", bad); err == nil || recorded() != 0 {
			t.Fatalf("%s was recorded %d times (%v)", what, recorded(), err)
		}
	}

	verify("receipts disabled everywhere", true, nil)
	// A policy saved in advance, with no notice at all.
	exec(`UPDATE chat.workspaces SET read_receipts_mode = 'direct_and_groups' WHERE id = $1::uuid`, fixture.workspaceID)
	verify("policy saved in advance", false, nil)

	if err := runNoticeScript(t, pool, "record-read-receipt-notice.sql", notice("published_at", instant("167 hours"))); err != nil {
		t.Fatal(err)
	}
	verify("an hour short of seven days", false, nil)
	if err := runNoticeScript(t, pool, "record-read-receipt-notice.sql", notice("published_at", instant("168 hours"), "channel", "o'canal")); err != nil {
		t.Fatal(err)
	}
	verify("seven days", true, nil)
	for scope, covered := range map[[2]string]bool{
		{"direct", "false"}: true, {"direct_and_groups", "false"}: true, {"direct_groups_and_channels", "false"}: false,
		// The switch reaches groups and channels only.
		{"direct", "true"}: true, {"direct_and_groups", "true"}: false,
	} {
		verify(strings.Join(scope[:], " names="), covered, asked(scope[0], scope[1]))
	}
	exec(`UPDATE chat.workspaces SET read_receipts_reader_names = true WHERE id = $1::uuid`, fixture.workspaceID)
	verify("names allowed since", false, nil)
	if err := runNoticeScript(t, pool, "verify-read-receipt-notice.sql", asked("everything", "true")); err == nil || strings.Contains(err.Error(), "no notice") {
		t.Fatalf("an unknown mode: %v", err)
	}

	// The trail holds what T-6 asks for, and no e-mail.
	var complete bool
	if err := pool.QueryRow(t.Context(), `
		SELECT bool_and(actor_user_id = $2::uuid AND resource = 'admin.workspace:' || $3 AND metadata ?& ARRAY['workspace_id','notice_version','mode','reader_names','published_at','channel','responsible_user_id']
		                AND metadata::text NOT LIKE '%@%') FROM auth.admin_audit_events WHERE action = $1`, action, fixture.owner, fixture.workspaceID).Scan(&complete); err != nil || !complete {
		t.Fatalf("complete = %v (%v)", complete, err)
	}
	// Recording a notice opened nothing.
	var mode string
	if err := pool.QueryRow(t.Context(), `SELECT read_receipts_mode FROM chat.workspaces WHERE id = $1::uuid`, fixture.workspaceID).Scan(&mode); err != nil || mode != "direct_and_groups" {
		t.Fatalf("mode = %s (%v)", mode, err)
	}
}
