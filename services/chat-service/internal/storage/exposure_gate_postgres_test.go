package storage_test

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// The collection gate (issue #1364, E7, migration 000089) on the exposure fixture.

const (
	exposureGateDown = "000089_read_exposure_gate.down.sql"
	gateRestoreRef   = "#1364-restore"
	gateProblems     = `SELECT COALESCE(string_agg(p, E'\n'), '') FROM chat.exposure_gate_problems() p`
	gateOpen         = `SELECT chat.exposure_collection_open()`
	gateRawExposure  = `INSERT INTO chat.message_exposure(workspace_id,channel_id,block,user_id,bits)
		VALUES('` + sequenceW + `','` + sequenceC + `',0,$1,set_bit(repeat('0',256)::bit(256),1,1))`
)

// asMigrator runs SQL as the owner of the schema whatever the connection's role is.
func asMigrator(t *testing.T, conn *pgx.Conn, sql string, args ...any) {
	t.Helper()
	tx, err := conn.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(t.Context(), `SET LOCAL ROLE nchat_migrator`); err == nil {
		_, err = tx.Exec(t.Context(), sql, args...)
	}
	if err != nil {
		_ = tx.Rollback(t.Context())
		t.Fatal(err)
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// openCollection is a fixture and not the procedure: an old notice of the widest
// scope in every workspace, given to everybody a test may use, and the gate open.
func openCollection(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	asMigrator(t, conn, `INSERT INTO auth.admin_audit_events(action,resource,result,metadata)
		SELECT 'admin.policy.read_receipts.notice', 'admin.workspace:' || id, 'success', jsonb_build_object('workspace_id', id, 'notice_version', 'fixture',
			'mode', 'direct_groups_and_channels', 'reader_names', 'true', 'published_at', now() - interval '8 days', 'channel', 'test', 'responsible_user_id', id)
		FROM chat.workspaces`)
	asMigrator(t, conn, `INSERT INTO chat.read_receipt_informed(workspace_id,user_id,mode,reader_names,notice_version,informed_at)
		SELECT w.id, u, 'direct_groups_and_channels', true, 'fixture', now() - interval '8 days'
		FROM chat.workspaces w, (SELECT id FROM auth.users UNION SELECT unnest($1::uuid[])) x(u) ON CONFLICT DO NOTHING`,
		[]string{sequenceID(70), sequenceID(71), receiptReader3})
	asMigrator(t, conn, `UPDATE chat.exposure_gate SET is_open = true, recovery_pending = false, approval_ref = '#test', writer_releases = 'test',
		database_oid = (SELECT oid FROM pg_database WHERE datname = current_database()), system_identifier = (SELECT system_identifier FROM pg_control_system())`)
}

// withoutGate runs what needs 000089 down, as the runbook orders it, and puts the
// gate back open.
func (w exposureWorld) withoutGate(t *testing.T, during func()) {
	t.Helper()
	sequenceExec(t, w.owner, `SELECT chat.close_exposure_collection('test')`)
	sequenceExec(t, w.owner, readChatMigration(t, exposureGateDown))
	during()
	sequenceExec(t, w.owner, readChatMigration(t, strings.Replace(exposureGateDown, ".down.", ".up.", 1)))
	sequenceExec(t, w.owner, sequenceScript(t, "grant-runtime.sql"))
	openCollection(t, w.owner)
}

// gateWorld is a database a gate can really be opened in: the record of the
// migration runner, e-mails for the scripts, a closed gate and nobody informed.
type gateWorld struct{ exposureWorld }

func newGateWorld(t *testing.T, target exposureTarget) gateWorld {
	t.Helper()
	w := gateWorld{newExposureWorld(t, target)}
	admin := sequenceConnection(t, w.dsn, "")
	sequenceExec(t, admin, `DROP TABLE IF EXISTS public.schema_migrations;
		CREATE TABLE public.schema_migrations(domain text, filename text, checksum_sha256 text, dirty boolean NOT NULL DEFAULT false, in_progress boolean NOT NULL DEFAULT false);
		INSERT INTO public.schema_migrations(domain,filename) VALUES('chat','000086_a'),('chat','000087_a'),('chat','000088_a'),('chat','000089_a');
		ALTER TABLE public.schema_migrations OWNER TO nchat_migrator`)
	sequenceExec(t, w.owner, `UPDATE auth.users SET email = CASE id WHEN '`+sequenceUser+`' THEN 'um@example.test' ELSE 'dois@example.test' END;
		UPDATE chat.workspace_members SET joined_at = now() - interval '1 year';
		UPDATE chat.workspaces SET read_receipts_mode = 'disabled';
		UPDATE chat.exposure_gate SET is_open = false, database_oid = NULL, system_identifier = NULL, approval_ref = NULL, writer_releases = NULL;
		TRUNCATE chat.read_receipt_informed, auth.admin_audit_events`)
	return w
}

// script runs an operator's script with its psql variables bound.
func (w gateWorld) script(t *testing.T, name string, variables ...string) error {
	t.Helper()
	var pairs []string
	for i, text := range variables {
		quoted := "'" + text + "'"
		if i%2 == 0 {
			quoted = ":" + quoted
		}
		pairs = append(pairs, quoted)
	}
	_, err := w.owner.Exec(t.Context(), strings.NewReplacer(pairs...).Replace(sequenceScript(t, name)))
	if err != nil {
		_, _ = w.owner.Exec(t.Context(), "ROLLBACK")
	}
	return err
}

func (w gateWorld) instant(t *testing.T, ago string) (at string) {
	t.Helper()
	if err := w.owner.QueryRow(t.Context(), `SELECT (now() - $1::text::interval)::text`, ago).Scan(&at); err != nil {
		t.Fatal(err)
	}
	return at
}

// notice publishes and then records that it reached every member of today.
func (w gateWorld) notice(t *testing.T, workspace, mode, names, ago string) {
	t.Helper()
	w.publish(t, workspace, mode, names, ago)
	var members string
	if err := w.owner.QueryRow(t.Context(), `SELECT COALESCE(string_agg(u.email::text, ','), '') FROM auth.users u
		JOIN chat.workspace_members m ON m.user_id = u.id AND m.status = 'active'
		JOIN chat.workspaces w ON w.id = m.workspace_id AND w.slug = $1`, workspace).Scan(&members); err != nil {
		t.Fatal(err)
	}
	if members == "" {
		return
	}
	if err := w.deliver(t, "workspace", workspace, "notice_version", "v-"+mode+"-"+names, "recipients", members); err != nil {
		t.Fatal(err)
	}
}

// deliver records who a notice reached: by default the second reader, just now.
func (w gateWorld) deliver(t *testing.T, changes ...string) error {
	t.Helper()
	v := map[string]string{"workspace": "seq", "notice_version": "v-direct_groups_and_channels-false", "recipients": "Dois@example.test , ",
		"delivered_at": w.instant(t, "1 minute"), "channel": "convite", "responsible_email": "um@example.test"}
	for i := 0; i+1 < len(changes); i += 2 {
		v[changes[i]] = changes[i+1]
	}
	var bound []string
	for key, value := range v {
		bound = append(bound, key, value)
	}
	return w.script(t, "record-read-receipt-notice-recipients.sql", bound...)
}

func (w gateWorld) publish(t *testing.T, workspace, mode, names, ago string) {
	t.Helper()
	if err := w.script(t, "record-read-receipt-notice.sql", "workspace", workspace, "notice_version", "v-"+mode+"-"+names, "mode", mode, "reader_names", names,
		"published_at", w.instant(t, ago), "channel", "canal", "responsible_email", "um@example.test"); err != nil {
		t.Fatal(err)
	}
}

func (w gateWorld) open(t *testing.T, restoreRef string) error {
	t.Helper()
	return w.script(t, "open-exposure-collection.sql", "approval_ref", "#1364-approval", "writer_releases", sequenceReleases, "restore_ref", restoreRef)
}

func (w gateWorld) mustOpen(t *testing.T, restoreRef string) {
	t.Helper()
	if err := w.open(t, restoreRef); err != nil {
		t.Fatal(err)
	}
	sequenceScalar(t, w.app, gateOpen, true)
}

func (w gateWorld) problems(t *testing.T) (all string) {
	t.Helper()
	if err := w.owner.QueryRow(t.Context(), gateProblems).Scan(&all); err != nil {
		t.Fatal(err)
	}
	return all
}

// requireNotCollected is a server, a direct writer and a sidebar with nothing.
func (w gateWorld) requireNotCollected(t *testing.T, what, accessContext string, want error) {
	t.Helper()
	before := w.fingerprint(t)
	if got := w.context(t); got != "" {
		t.Fatalf("%s: the sidebar gave %q", what, got)
	}
	if recorded, err := w.record(t, accessContext, sequenceID(1)); recorded || !errors.Is(err, want) {
		t.Fatalf("%s: recorded = %v (%v), want %v", what, recorded, err, want)
	}
	if _, err := w.app.Exec(t.Context(), gateRawExposure, sequenceUser2); err != nil {
		t.Fatalf("%s: a writer that knows no gate failed: %v", what, err)
	}
	if w.fingerprint(t) != before {
		t.Fatalf("%s: something was stored", what)
	}
}

// ── Opening ─────────────────────────────────────────────────────────────────

// The capability alone is what these stores are: without the procedure they give
// and keep nothing, and closing stops them at once and erases nothing.
func TestMessageSequencePostgreSQL_NothingIsCollectedUntilTheGateOpens(t *testing.T) {
	for _, target := range exposureTargets {
		t.Run(target.name, func(t *testing.T) {
			w := newGateWorld(t, target)
			w.send(t, 1, 4)
			w.notice(t, "seq", "direct_groups_and_channels", "true", "8 days")
			setReceiptMode(t, w.app, readreceiptpolicy.DirectGroupsAndChannels)
			w.requireNotCollected(t, "configuration alone", "guess", domain.ErrNotFound)

			w.mustOpen(t, "")
			w.expose(t, "open", true, sequenceID(1))
			receipts, pending := w.fingerprint(t), w.context(t)
			if err := w.open(t, ""); err != nil || w.context(t) != pending {
				t.Fatalf("opening what is open: %v", err)
			}
			for range 2 {
				if err := w.script(t, "close-exposure-collection.sql", "reason", "rollback"); err != nil {
					t.Fatal(err)
				}
			}
			w.requireNotCollected(t, "closed again", pending, domain.ErrNotFound)
			if w.fingerprint(t) != receipts {
				t.Fatal("closing touched the receipts")
			}
			w.mustOpen(t, "")
			w.requireStale(t, "from before the closing", pending, sequenceID(2))
			w.expose(t, "a new context", true, sequenceID(2))
			sequenceScalar(t, w.owner, `SELECT string_agg(metadata->>'state', ',' ORDER BY id) FROM auth.admin_audit_events
				WHERE action = 'admin.policy.read_receipts.collection'`, "open,closed,closed,open")
		})
	}
}

// Every condition by itself keeps it closed, and the refusal says which.
func TestMessageSequencePostgreSQL_OpeningRefusesWhatItCannotVouchFor(t *testing.T) {
	w := newGateWorld(t, exposureTargets[0])
	w.send(t, 1, 4)
	w.notice(t, "seq", "direct_and_groups", "false", "8 days")
	setReceiptMode(t, w.owner, readreceiptpolicy.DirectAndGroups)
	if got := w.problems(t); got != "" {
		t.Fatalf("the fixture cannot be opened: %s", got)
	}
	admin := sequenceConnection(t, w.dsn, "")
	const bits = `ALTER TABLE chat.message_exposure DISABLE TRIGGER USER;
		INSERT INTO chat.message_exposure(workspace_id,channel_id,block,user_id,bits) VALUES('` + sequenceW + `','` + sequenceC + `',%s,'%s',set_bit(repeat('0',256)::bit(256),%d,1));
		ALTER TABLE chat.message_exposure ENABLE TRIGGER USER`
	for name, tc := range map[string]struct{ sql, want string }{
		"no notice":                    {`DELETE FROM auth.admin_audit_events`, "notice: none of this scope"},
		"a wider policy":               {`UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE slug = 'seq'`, "seq (direct_groups_and_channels)"},
		"names":                        {`UPDATE chat.workspaces SET read_receipts_reader_names = true WHERE slug = 'seq'`, "seq (direct_and_groups, names)"},
		"another workspace":            {`UPDATE chat.workspaces SET read_receipts_mode = 'direct' WHERE slug = 'other'`, "other (direct)"},
		"no record of migrations":      {`DROP TABLE public.schema_migrations`, "migrations: there is no record"},
		"a migration missing":          {`DELETE FROM public.schema_migrations WHERE filename = '000088_a'`, "migrations: chat/000086 to 000089"},
		"a dirty migration":            {`UPDATE public.schema_migrations SET dirty = true WHERE filename = '000087_a'`, "migrations: chat/000086 to 000089"},
		"a trigger disabled":           {`ALTER TABLE chat.dm_members DISABLE TRIGGER access_mark_update`, "triggers: 17 of 18"},
		"a trigger dropped":            {`DROP TRIGGER access_mark_delete ON chat.channel_members`, "schema: missing or changed"},
		"the barrier replaced":         {`CREATE OR REPLACE FUNCTION chat.message_exposure_reader_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`, "message_exposure_reader_barrier"},
		"the removal gone":             {`DROP FUNCTION chat.remove_deleted_account_exposures(uuid, integer)`, "remove_deleted_account_exposures"},
		"a constraint gone":            {`ALTER TABLE chat.message_exposure DROP CONSTRAINT message_exposure_minutes_check`, "message_exposure_minutes_check"},
		"receipts on by default":       {`ALTER TABLE chat.workspaces ALTER read_receipts_mode SET DEFAULT 'direct'`, "column:read_receipts_mode"},
		"a workspace without its mark": {`DELETE FROM chat.access_marks WHERE scope_id = '` + sequenceW + `'`, "access marks: missing for workspaces seq"},
		"a runtime that may write":     {`GRANT INSERT ON chat.read_receipt_informed TO nchat_app`, "grants: the runtime can write"},
		"sequencing not active":        {`DELETE FROM message_sequence_private.activation`, "message sequence:"},
		"a message without a number": {`SET LOCAL session_replication_role = replica; UPDATE chat.messages SET message_seq = NULL WHERE message_seq = 2;
			SET LOCAL session_replication_role = origin`, "message sequence: message sequence data or counters are inconsistent"},
		"a bit past the last number":     {fmt.Sprintf(bits, "0", sequenceUser2, 5), "exposures: 1 rows refer to sequences"},
		"a bit before the first":         {fmt.Sprintf(bits, "-1", sequenceUser2, 255), "exposures: 1 rows refer to sequences"},
		"receipts of a deleted account":  {fmt.Sprintf(bits, "0", sequenceID(70), 1), "exposures: some belong to accounts permanently deleted"},
		"a recovery nobody accounted":    {`SELECT chat.close_exposure_collection('repair', true)`, "recovery:"},
		"a gate opened in another place": {`UPDATE chat.exposure_gate SET database_oid = 1, system_identifier = 1`, "recovery:"},
		"no gate":                        {`DELETE FROM chat.exposure_gate`, "gate: its row is missing"},
	} {
		t.Run(name, func(t *testing.T) {
			tx, err := admin.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(t.Context()) }()
			if _, err := tx.Exec(t.Context(), `SET LOCAL session_replication_role = origin`); err != nil {
				t.Fatal(err)
			}
			if _, err := tx.Exec(t.Context(), tc.sql); err != nil {
				t.Fatal(err)
			}
			_, err = tx.Exec(t.Context(), `SELECT chat.open_exposure_collection('#1364', $1)`, sequenceReleases)
			if message, _ := sequenceRejection(t, err, "55000"); !strings.Contains(message, "stays closed") || !strings.Contains(message, tc.want) {
				t.Fatalf("refused with %q, want %q", message, tc.want)
			}
		})
	}
	for name, sql := range map[string]string{
		"no approval":     `SELECT chat.open_exposure_collection(NULL, '` + sequenceReleases + `')`,
		"no release":      `SELECT chat.open_exposure_collection('#1364', NULL)`,
		"half a release":  `SELECT chat.open_exposure_collection('#1364', 'blue=abc')`,
		"a bad reference": `SELECT chat.open_exposure_collection('#1364', '` + sequenceReleases + `', '?')`,
	} {
		if _, err := w.owner.Exec(t.Context(), sql); pgCode(err) != "22023" {
			t.Errorf("%s: %v", name, err)
		}
	}
	_, err := w.owner.Exec(t.Context(), `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT chat.open_exposure_collection('#1364', '`+sequenceReleases+`')`)
	sequenceError(t, err, "55000")
	sequenceExec(t, w.owner, "ROLLBACK")

	sequenceScalar(t, w.app, gateOpen, false)
	if err := w.script(t, "verify-exposure-collection.sql"); err != nil {
		t.Fatal(err)
	}
	w.mustOpen(t, "")
	if err := w.script(t, "verify-exposure-collection.sql"); err != nil {
		t.Fatalf("what was opened no longer verifies: %v", err)
	}
	sequenceExec(t, w.owner, `DELETE FROM public.schema_migrations`)
	if err := w.script(t, "verify-exposure-collection.sql"); err == nil || !strings.Contains(err.Error(), "migrations:") {
		t.Fatalf("a verification that should fail: %v", err)
	}
}

// History the backfill has not reached is consistent, and still not ready.
func TestMessageSequencePostgreSQL_OpeningWaitsForTheBackfill(t *testing.T) {
	_, owner := sequenceSetup(t)
	sequenceExec(t, owner, `INSERT INTO chat.messages(id,workspace_id,channel_id,sender_id,body_text) VALUES($1,$2,$3,$4,'history')`,
		sequenceID(1), sequenceW, sequenceC, sequenceUser)
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, sequenceActivation(t))
	var got string
	if err := owner.QueryRow(t.Context(), gateProblems).Scan(&got); err != nil || !strings.Contains(got, "message sequence: 1 messages without one") {
		t.Fatalf("problems = %q (%v)", got, err)
	}
}

// ── The notice, judged in one place ─────────────────────────────────────────

func TestMessageSequencePostgreSQL_WhatANoticeCovers(t *testing.T) {
	w := newGateWorld(t, exposureTargets[0])
	covers := func(what string, want bool, mode string, names bool) {
		t.Helper()
		var got bool
		if err := w.app.QueryRow(t.Context(), `SELECT chat.read_receipt_notice_covers($1, $2, $3)`, sequenceW, mode, names).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: %s names=%v covered = %v (%v), want %v", what, mode, names, got, err, want)
		}
	}
	covers("nothing to tell", true, "disabled", true)
	covers("nothing recorded", false, "direct", false)
	const record = `INSERT INTO auth.admin_audit_events(action,resource,result,metadata) SELECT 'admin.policy.read_receipts.notice', $1, $2,
		jsonb_build_object('workspace_id', $3::text, 'notice_version', 'v1', 'mode', 'direct_and_groups', 'reader_names', 'false',
		'published_at', now() - interval '168 hours', 'channel', 'c', 'responsible_user_id', 'u') || $4::jsonb`
	mine, theirs := "admin.workspace:"+sequenceW, "admin.workspace:"+sequenceW2
	for name, tc := range map[string]struct{ resource, result, workspace, changes string }{
		"another workspace's":     {theirs, "success", sequenceW2, `{}`},
		"filed under another":     {theirs, "success", sequenceW, `{}`},
		"about another":           {mine, "success", sequenceW2, `{}`},
		"a refusal":               {mine, "denied", sequenceW, `{}`},
		"no version":              {mine, "success", sequenceW, `{"notice_version":" "}`},
		"no channel":              {mine, "success", sequenceW, `{"channel":null}`},
		"nobody responsible":      {mine, "success", sequenceW, `{"responsible_user_id":""}`},
		"no date":                 {mine, "success", sequenceW, `{"published_at":null}`},
		"a date that is none":     {mine, "success", sequenceW, `{"published_at":"2025-99-99T00:00:00Z"}`},
		"for ever ago":            {mine, "success", sequenceW, `{"published_at":"-infinity"}`},
		"a word for a date":       {mine, "success", sequenceW, `{"published_at":"yesterday"}`},
		"in the future":           {mine, "success", sequenceW, `{"published_at":"2999-01-01T00:00:00Z"}`},
		"an unknown scope":        {mine, "success", sequenceW, `{"mode":"everything"}`},
		"a scope of another type": {mine, "success", sequenceW, `{"mode":["direct"]}`},
	} {
		sequenceExec(t, w.owner, record, tc.resource, tc.result, tc.workspace, tc.changes)
		covers(name, false, "direct", false)
	}
	sequenceExec(t, w.owner, "BEGIN") // now() stands still, so the limit is exact.
	for _, tc := range []struct {
		ago  string
		want bool
	}{{"167:59:59.999999", false}, {"168:00:00", true}} {
		sequenceExec(t, w.owner, record, mine, "success", sequenceW, "{}")
		sequenceExec(t, w.owner, `UPDATE auth.admin_audit_events SET metadata = metadata || jsonb_build_object('published_at', now() - $1::text::interval)
			WHERE id = (SELECT max(id) FROM auth.admin_audit_events)`, tc.ago)
		sequenceScalar(t, w.owner, `SELECT chat.read_receipt_notice_covers($1, 'direct', false)`, tc.want, sequenceW)
	}
	sequenceExec(t, w.owner, "COMMIT")
	covers("up to its scope", true, "direct_and_groups", false)
	covers("names do not reach direct", true, "direct", true)
	covers("past its scope", false, "direct_groups_and_channels", false)
	covers("names nobody was told of", false, "direct_and_groups", true)
}

// ── Changing a policy while it is open ──────────────────────────────────────

func TestMessageSequencePostgreSQL_AnOpenGateGuardsThePolicies(t *testing.T) {
	w := newGateWorld(t, exposureTargets[0])
	set := func(mode string, names bool) error {
		_, err := w.app.Exec(t.Context(), `UPDATE chat.workspaces SET read_receipts_mode = $2, read_receipts_reader_names = $3 WHERE id = $1`, sequenceW, mode, names)
		return err
	}
	allowed := func(what, mode string, names bool) {
		t.Helper()
		if err := set(mode, names); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	refused := func(what, mode string, names bool) {
		t.Helper()
		err := set(mode, names)
		sequenceError(t, err, "55000")
		requirePostgresConstraint(t, err, "read_receipt_notice_required")
	}
	allowed("ahead of the activation", "direct_groups_and_channels", true)
	allowed("and back", "disabled", false)
	w.mustOpen(t, "")

	refused("no notice", "direct", false)
	w.notice(t, "other", "direct_groups_and_channels", "true", "8 days")
	refused("another workspace's notice", "direct", false)
	w.notice(t, "seq", "direct_and_groups", "false", "167 hours")
	refused("an hour early", "direct", false)
	w.notice(t, "seq", "direct_and_groups", "false", "168 hours")
	allowed("told", "direct_and_groups", false)
	refused("past what was told", "direct_groups_and_channels", false)
	refused("names", "direct_and_groups", true)
	allowed("narrower, and names that reach nobody", "direct", true)
	refused("wider, and now they would", "direct_and_groups", true)
	allowed("off", "disabled", true)
	// The record gone, turning on again is a widening like any other.
	sequenceExec(t, w.owner, `DELETE FROM auth.admin_audit_events WHERE action LIKE '%notice'`)
	refused("on again without a notice", "direct", false)
	allowed("the same again", "disabled", true)
	_, err := w.app.Exec(t.Context(), `INSERT INTO chat.workspaces(slug,name,read_receipts_mode) VALUES('born','Born','direct')`)
	sequenceError(t, err, "55000")
	sequenceExec(t, w.app, `BEGIN; INSERT INTO chat.workspaces(slug,name) VALUES('born','Born');
		INSERT INTO chat.channels(workspace_id,slug,display_name,type,is_general) SELECT id, 'general', 'General', 'public', true FROM chat.workspaces WHERE slug = 'born'; COMMIT`)
	sequenceExec(t, w.app, `UPDATE chat.workspaces SET name = 'Renamed' WHERE slug = 'born'`)

	sequenceExec(t, w.owner, `DELETE FROM chat.exposure_gate`)
	refused("a gate that is not there", "direct", false)
}

// A policy and an opening that overlap: whichever commits second sees the first.
func TestMessageSequencePostgreSQL_WideningAndOpeningCannotMissEachOther(t *testing.T) {
	w := newGateWorld(t, exposureTargets[0])
	monitor, other := sequenceConnection(t, w.dsn, ""), sequenceConnection(t, w.dsn, "nchat_app")
	const widen = `UPDATE chat.workspaces SET read_receipts_mode = 'direct' WHERE id = '` + sequenceW + `'`
	open := `SELECT chat.open_exposure_collection('#1364', '` + sequenceReleases + `')`
	second := func(first, conn *pgx.Conn, sql string) error {
		t.Helper()
		done := make(chan error, 1)
		go func() { _, err := conn.Exec(t.Context(), sql); done <- err }()
		sequenceWaitForLock(t, monitor, conn, first)
		sequenceExec(t, first, "COMMIT")
		return <-done
	}

	sequenceExec(t, other, "BEGIN")
	sequenceExec(t, other, widen)
	message, _ := sequenceRejection(t, second(other, w.owner, open), "55000")
	if !strings.Contains(message, "seq (direct)") {
		t.Fatalf("the opening did not see the policy: %s", message)
	}
	sequenceExec(t, w.app, `UPDATE chat.workspaces SET read_receipts_mode = 'disabled'`)

	sequenceExec(t, w.owner, "BEGIN")
	sequenceExec(t, w.owner, open)
	requirePostgresConstraint(t, second(w.owner, other, widen), "read_receipt_notice_required")
	sequenceScalar(t, w.app, gateOpen, true)
	sequenceScalar(t, w.app, `SELECT read_receipts_mode FROM chat.workspaces WHERE id = $1`, "disabled", sequenceW)
}

// ── Who was not told ────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_NobodyIsCollectedFromBeforeBeingTold(t *testing.T) {
	for _, target := range exposureTargets {
		t.Run(target.name, func(t *testing.T) {
			w := newGateWorld(t, target)
			w.send(t, 1, 9)
			// Joined after the notice went out: an account, an SSO enrolment, an invitation.
			sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET joined_at = now() - interval '7 days' WHERE user_id = $1`, sequenceUser2)
			w.publish(t, "seq", "direct_groups_and_channels", "false", "8 days")
			setReceiptMode(t, w.owner, readreceiptpolicy.DirectGroupsAndChannels)
			w.mustOpen(t, "")
			w.requireNotCollected(t, "a newcomer", "guess", domain.ErrExposureContextStale)

			deliver := func(changes ...string) error { return w.deliver(t, changes...) }
			for what, change := range map[string][2]string{
				"a version nobody published": {"notice_version", "v9"}, "another workspace": {"workspace", "other"},
				"one who is no member": {"recipients", "dois@example.test,nobody@example.test"}, "no one": {"recipients", " , "},
				"not yet": {"delivered_at", w.instant(t, "-1 hour")}, "before it was published": {"delivered_at", w.instant(t, "9 days")},
				"no channel": {"channel", " "}, "nobody responsible": {"responsible_email", "x@example.test"},
			} {
				if err := deliver(change[0], change[1]); pgCode(err) != "22023" {
					t.Fatalf("%s: %v", what, err)
				}
			}
			w.requireNotCollected(t, "after refusals", "guess", domain.ErrExposureContextStale)
			if err := deliver(); err != nil {
				t.Fatal(err)
			}
			w.expose(t, "told", true, sequenceID(1))
			pending := w.context(t)
			sequenceScalar(t, w.owner, `SELECT count(*) = 1 AND bool_and(metadata::text NOT LIKE '%@%') FROM auth.admin_audit_events
				WHERE action = 'admin.policy.read_receipts.notice_delivered' AND resource = 'admin.user:' || $1`, true, sequenceUser2)

			// Told of less than the policy has become: collection stops, what was stored stays.
			w.publish(t, "seq", "direct_groups_and_channels", "true", "8 days")
			sequenceExec(t, w.app, `UPDATE chat.workspaces SET read_receipts_reader_names = true WHERE id = $1`, sequenceW)
			w.requireNotCollected(t, "names since", pending, domain.ErrExposureContextStale)
			w.requireExposed(t, "from when they were told", []int64{1})
			if err := deliver("notice_version", "v-direct_groups_and_channels-true"); err != nil {
				t.Fatal(err)
			}
			w.requireStale(t, "from before the names", pending, sequenceID(2))
			w.expose(t, "told of names", true, sequenceID(2))

			// Leaving and coming back by whatever way is not a new reader.
			sequenceExec(t, w.app, `UPDATE chat.workspace_members SET status = 'suspended' WHERE user_id = $1`, sequenceUser2)
			sequenceExec(t, w.app, `UPDATE chat.workspace_members SET status = 'active' WHERE user_id = $1`, sequenceUser2)
			w.expose(t, "back", true, sequenceID(3))
		})
	}
}

// Recording that a notice went out says nothing about whom it reached. Membership at
// the time of the record is no evidence: whoever was suspended, or not there yet, when
// it was published would count as told (decision T-6).
func TestMessageSequencePostgreSQL_RecordingANoticeTellsNobody(t *testing.T) {
	const version = "v-direct_groups_and_channels-false"
	for what, sql := range map[string]string{
		"a membership suspended meanwhile": `UPDATE chat.workspace_members SET status = 'suspended' WHERE user_id = '` + sequenceUser2 + `';
			UPDATE chat.workspace_members SET status = 'active' WHERE user_id = '` + sequenceUser2 + `'`,
		"an account suspended meanwhile": `UPDATE auth.users SET status = 'suspended' WHERE id = '` + sequenceUser2 + `';
			UPDATE auth.users SET status = 'active' WHERE id = '` + sequenceUser2 + `'`,
		"an account created meanwhile": `CREATE TEMP TABLE born ON COMMIT DROP AS SELECT * FROM auth.users WHERE id = '` + sequenceUser2 + `';
			CREATE TEMP TABLE session ON COMMIT DROP AS SELECT * FROM auth.user_sessions WHERE user_id = '` + sequenceUser2 + `';
			DELETE FROM auth.user_sessions WHERE user_id = '` + sequenceUser2 + `';
			DELETE FROM chat.workspace_members WHERE user_id = '` + sequenceUser2 + `';
			DELETE FROM auth.users WHERE id = '` + sequenceUser2 + `';
			INSERT INTO auth.users SELECT * FROM born; INSERT INTO auth.user_sessions SELECT * FROM session;
			INSERT INTO chat.workspace_members(workspace_id,user_id,role) VALUES('` + sequenceW + `','` + sequenceUser2 + `','member')`,
		"an old account admitted meanwhile": `DELETE FROM chat.workspace_members WHERE user_id = '` + sequenceUser2 + `';
			INSERT INTO chat.workspace_members(workspace_id,user_id,role) VALUES('` + sequenceW + `','` + sequenceUser2 + `','member')`,
		"a member all along, not listed": `SELECT 1`,
	} {
		t.Run(what, func(t *testing.T) {
			w := newGateWorld(t, exposureTargets[0])
			w.send(t, 1, 4)
			sequenceExec(t, w.owner, sql)
			w.publish(t, "seq", "direct_groups_and_channels", "false", "8 days")
			published := w.instant(t, "8 days")
			setReceiptMode(t, w.owner, readreceiptpolicy.DirectGroupsAndChannels)
			w.mustOpen(t, "")
			w.requireNotCollected(t, "published, nobody named", "guess", domain.ErrExposureContextStale)

			// Naming who it did reach covers them and nobody else.
			if err := w.deliver(t, "notice_version", version, "recipients", "um@example.test", "delivered_at", published); err != nil {
				t.Fatal(err)
			}
			sequenceScalar(t, w.app, `SELECT chat.reader_was_informed($1, $2)`, true, sequenceW, sequenceUser)
			w.requireNotCollected(t, "somebody else named", "guess", domain.ErrExposureContextStale)

			// Told of a narrower text: its scope counts, not that of the newest notice.
			w.publish(t, "seq", "direct", "false", "8 days")
			if err := w.deliver(t, "notice_version", "v-direct-false"); err != nil {
				t.Fatal(err)
			}
			w.requireNotCollected(t, "another version", "guess", domain.ErrExposureContextStale)

			if err := w.deliver(t); err != nil {
				t.Fatal(err)
			}
			w.expose(t, "recorded since", true, sequenceID(1))
		})
	}
}

// A guest invited later, and another workspace of somebody who was told in one.
func TestMessageSequencePostgreSQL_BeingToldIsPerWorkspaceAndPerPerson(t *testing.T) {
	w := newGateWorld(t, exposureTargets[0])
	for _, slug := range []string{"seq", "other"} {
		w.notice(t, slug, "direct_groups_and_channels", "true", "8 days")
	}
	sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels'
		WHERE slug IN ('seq','other')`)
	w.mustOpen(t, "")
	sequenceExec(t, w.app, `INSERT INTO chat.workspace_members(workspace_id,user_id,role) VALUES($1,$2,'guest')`, sequenceW2, sequenceUser2)
	for _, tc := range []struct {
		workspace string
		want      bool
	}{{sequenceW, true}, {sequenceW2, false}} {
		sequenceScalar(t, w.app, `SELECT chat.reader_was_informed($1, $2)`, tc.want, tc.workspace, sequenceUser2)
	}
	// Membership of a type the policy leaves out stores nothing, told or not.
	setReceiptMode(t, w.app, readreceiptpolicy.Direct)
	sequenceExec(t, w.app, gateRawExposure, sequenceUser2)
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(0))
}

// ── Recovery, permissions and the way down ──────────────────────────────────

func TestMessageSequencePostgreSQL_ARestoredGateIsClosed(t *testing.T) {
	w := newGateWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	w.notice(t, "seq", "direct_groups_and_channels", "true", "8 days")
	setReceiptMode(t, w.owner, readreceiptpolicy.DirectGroupsAndChannels)
	w.mustOpen(t, "")
	w.expose(t, "before", true, sequenceID(1))
	pending := w.context(t)

	// A logical restore is another database: the row says open, and it is not.
	sequenceExec(t, w.owner, `UPDATE chat.exposure_gate SET database_oid = 1`)
	w.requireNotCollected(t, "another database", pending, domain.ErrNotFound)
	if err := w.open(t, ""); err == nil || !strings.Contains(err.Error(), "recovery:") {
		t.Fatalf("opened without accounting for the restore: %v", err)
	}
	w.mustOpen(t, gateRestoreRef)
	w.requireStale(t, "from the snapshot", pending, sequenceID(2))

	// A physical one keeps its identity: the operator's script is what closes it.
	if err := w.script(t, "invalidate-exposure-contexts.sql"); err != nil {
		t.Fatal(err)
	}
	w.requireNotCollected(t, "invalidated", pending, domain.ErrNotFound)
	if err := w.open(t, ""); err == nil || !strings.Contains(err.Error(), "recovery:") {
		t.Fatalf("opened without accounting for the recovery: %v", err)
	}
	w.mustOpen(t, gateRestoreRef)
	w.requireExposed(t, "the receipts of the snapshot", []int64{1})
	sequenceScalar(t, w.owner, `SELECT count(*) FROM auth.admin_audit_events WHERE metadata->>'restore_ref' = $1`, int64(2), gateRestoreRef)
}

func TestMessageSequencePostgreSQL_TheRuntimeCannotOpenTheGate(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[0])
	for _, sql := range []string{
		`UPDATE chat.exposure_gate SET is_open = true`, `INSERT INTO chat.exposure_gate(controls) VALUES('{}')`, `DELETE FROM chat.exposure_gate`,
		`SELECT 1 FROM chat.exposure_gate FOR SHARE`, `UPDATE chat.read_receipt_informed SET reader_names = true`, `DELETE FROM chat.read_receipt_informed`,
		`INSERT INTO chat.read_receipt_informed VALUES('` + sequenceW + `','` + sequenceUser + `','direct',false,'v',now())`,
		`SELECT chat.open_exposure_collection('#1364','x')`, `SELECT chat.close_exposure_collection('x')`, `SELECT chat.exposure_gate_problems()`,
		`ALTER TABLE chat.message_exposure DISABLE TRIGGER message_exposure_collection_gate`,
	} {
		_, err := w.app.Exec(t.Context(), sql)
		if code := pgCode(err); code != "42501" {
			t.Errorf("%s: SQLSTATE %q (%v)", sql, code, err)
		}
	}
}

func TestMessageSequencePostgreSQL_TheGateGoesDownClosed(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[3])
	w.send(t, 1, 4)
	w.expose(t, "a receipt", true, sequenceID(1))
	receipts := w.fingerprint(t)
	down := readChatMigration(t, exposureGateDown)
	_, rest, _ := strings.Cut(down, "-- @guard\n")
	guard, _, found := strings.Cut(rest, "-- @end-guard\n")
	if !found {
		t.Fatal("the down of 000089 lost its guard markers: a refusal would leave it dirty")
	}
	for name, sql := range map[string]string{"guard": guard, "down": down} {
		_, err := w.owner.Exec(t.Context(), sql)
		if message, _ := sequenceRejection(t, err, "55000"); !strings.Contains(message, "000089 does not go down") {
			t.Fatalf("%s: %s", name, message)
		}
		sequenceExec(t, w.owner, "ROLLBACK")
	}
	w.withoutGate(t, func() {
		sequenceScalar(t, w.owner, `SELECT to_regclass('chat.exposure_gate') IS NULL AND to_regclass('chat.read_receipt_informed') IS NULL
			AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname ~ 'exposure_collection_gate|read_receipt_policy_guard')
			AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname ~ 'exposure_collection|exposure_gate|exposure_controls|read_receipt_|reader_was')`, true)
	})
	if w.fingerprint(t) != receipts {
		t.Fatal("going down and up touched the receipts")
	}
	w.expose(t, "after both", true, sequenceID(2))
}
