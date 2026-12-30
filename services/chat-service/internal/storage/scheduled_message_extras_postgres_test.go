package storage_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1395: what a scheduled message carries, from the request to the sent
// message, through the ordinary send path against a real PostgreSQL.

type extrasFixture struct {
	pool      *pgxpool.Pool
	ctx       context.Context
	store     *storage.PGXScheduledMessageStore
	messages  *service.MessageService
	scheduled *service.ScheduledMessageService
}

func extrasPostgres(t *testing.T) extrasFixture {
	t.Helper()
	pool, ctx := scheduledPostgres(t)
	f := extrasFixture{pool: pool, ctx: ctx, store: storage.NewPGXScheduledMessageStore(pool)}
	f.exec(t, `UPDATE auth.users SET status = 'active' WHERE id = $1`, smOther)
	for _, user := range []string{smAuthor, smOther} {
		f.exec(t, `INSERT INTO chat.workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, smWS, user)
	}
	f.messages = service.NewMessageService(
		storage.NewPGXChannelStore(pool), storage.NewPGXDMStore(pool), storage.NewPGXMessageStore(pool))
	f.scheduled = service.NewScheduledMessageService(f.store, f.messages, nil, nil)
	return f
}

func (f extrasFixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// file is an upload waiting in the author's composer.
func (f extrasFixture) file(t *testing.T, uploader, status string) string {
	t.Helper()
	id := uuid.NewString()
	f.exec(t, `INSERT INTO files.attachments
		(id, workspace_id, uploader_id, destination_kind, channel_id, original_filename, status, draft_expires_at)
		VALUES ($1, $2, $3, 'channel', $4, 'foto.png', $5, now() + interval '1 hour')`, id, smWS, uploader, smChannel, status)
	return id
}

// keptFor is how long file-service will keep the file; zero once it is sent.
func (f extrasFixture) keptFor(t *testing.T, id string) time.Duration {
	t.Helper()
	var at *time.Time
	if err := f.pool.QueryRow(f.ctx, `SELECT draft_expires_at FROM files.attachments WHERE id = $1`, id).Scan(&at); err != nil {
		t.Fatal(err)
	}
	if at == nil {
		return 0
	}
	return time.Until(*at)
}

func (f extrasFixture) say(t *testing.T, author, text string) domain.Message {
	t.Helper()
	m, err := f.messages.CreateChannelMessage(f.ctx, service.CreateChannelMessageInput{
		WorkspaceID: smWS, ChannelID: smChannel, SenderID: author, BodyText: text, BodyFormat: "v3"})
	if err != nil {
		t.Fatalf("send %q: %v", text, err)
	}
	return m
}

func extrasInput(extras domain.ScheduledExtras) service.ScheduleMessageInput {
	return service.ScheduleMessageInput{
		WorkspaceID: smWS, SenderID: smAuthor, TargetType: domain.ScheduledTargetChannel, TargetID: smChannel,
		BodyText: "veja", BodyFormat: "v3", Priority: domain.MessagePriorityUrgent,
		SendAt: time.Now().Add(48 * time.Hour), ScheduledExtras: extras,
	}
}

func (f extrasFixture) schedule(t *testing.T, extras domain.ScheduledExtras) domain.ScheduledMessage {
	t.Helper()
	m, err := f.scheduled.Schedule(f.ctx, extrasInput(extras))
	if err != nil {
		t.Fatalf("schedule: %v", err)
	}
	return m
}

// carried is what the author sees the message carry.
func carried(m domain.ScheduledMessage) string {
	names := make([]string, len(m.Attachments))
	for i, file := range m.Attachments {
		names[i] = file.Filename
	}
	parent := "-"
	if m.Parent != nil {
		parent = m.Parent.AuthorDisplayName + ": " + m.Parent.BodyText
	}
	return fmt.Sprintf("%s %s ack=%t persistent=%t", strings.Join(names, ","), parent,
		m.AcknowledgementRequired, m.PersistentNotifications)
}

// due makes every row's time arrive.
func (f extrasFixture) due(t *testing.T) {
	t.Helper()
	f.exec(t, `UPDATE chat.scheduled_messages SET deliver_at = now() - interval '1 second' WHERE deliver_at IS NOT NULL`)
}

func (f extrasFixture) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(f.ctx, sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestScheduledStorePostgreSQL_SendsEverythingTheMessageCarries(t *testing.T) {
	f := extrasPostgres(t)
	parent := f.say(t, smOther, "pergunta")
	first, second := f.file(t, smAuthor, "clean"), f.file(t, smAuthor, "pending_scan")
	extras := domain.ScheduledExtras{
		ParentMessageID: parent.ID, AttachmentIDs: []string{second, first},
		AcknowledgementRequired: true, PersistentNotifications: true,
	}
	f.schedule(t, extras)

	list, err := f.scheduled.List(f.ctx, smWS, smAuthor, domain.ScheduledTargetChannel, smChannel)
	if err != nil || len(list) != 1 {
		t.Fatalf("list %+v %v", list, err)
	}
	if got, want := carried(list[0]), "foto.png,foto.png Outra: pergunta ack=true persistent=true"; got != want || list[0].Attachments[0].ID != second {
		t.Fatalf("author reads %q, want %q", got, want)
	}
	if until := time.Until(list[0].SendAt).Round(time.Hour); until != 48*time.Hour {
		t.Fatalf("send_at reads %s away, want the author's 48h", until)
	}
	if kept := f.keptFor(t, first); kept < 31*24*time.Hour {
		t.Fatalf("file kept for %s, want well past the send", kept)
	}

	f.scheduled.DispatchDue(f.ctx)
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages`); n != 1 {
		t.Fatalf("%d rows before the time, want 1 waiting", n)
	}
	f.due(t)
	f.scheduled.DispatchDue(f.ctx)
	if n := f.count(t, `SELECT count(*) FROM chat.messages
		WHERE sender_id = $1 AND parent_message_id = $2 AND acknowledgement_required AND persistent_notifications`,
		smAuthor, parent.ID); n != 1 {
		t.Fatalf("%d messages with everything, want 1", n)
	}
	if n := f.count(t, `SELECT count(*) FROM chat.message_attachments ma
		JOIN files.attachments a ON a.id = ma.attachment_id AND a.draft_expires_at IS NULL
		WHERE a.id = ANY($1::text[]::uuid[]) AND NOT EXISTS (SELECT 1 FROM chat.scheduled_messages)`,
		[]string{first, second}); n != 2 {
		t.Fatalf("%d files on the message with the row settled, want 2", n)
	}
}

// The message was created and the replica died before settling the row. The next
// claim must recognize it: one message, no failure, files where they are.
func TestScheduledStorePostgreSQL_CrashAfterTheSendDoesNotSendTwice(t *testing.T) {
	f := extrasPostgres(t)
	file := f.file(t, smAuthor, "clean")
	row := f.schedule(t, domain.ScheduledExtras{AttachmentIDs: []string{file}})
	f.due(t)
	claimed, err := f.store.ClaimDueScheduled(f.ctx, 1, time.Minute)
	if err != nil || len(claimed) != 1 {
		t.Fatalf("claim %v %v", claimed, err)
	}
	if _, err := f.messages.CreateChannelMessage(f.ctx, service.CreateChannelMessageInput{
		WorkspaceID: smWS, ChannelID: smChannel, SenderID: smAuthor, BodyText: claimed[0].BodyText,
		BodyFormat: claimed[0].BodyFormat, Priority: claimed[0].Priority,
		AttachmentIDs: claimed[0].AttachmentIDs, IdempotencyKey: "scheduled:" + row.ID}); err != nil {
		t.Fatal(err)
	}
	f.exec(t, `UPDATE chat.scheduled_messages SET lease_until = now() - interval '1 second'`)

	f.scheduled.DispatchDue(f.ctx)
	if n := f.count(t, `SELECT count(*) FROM chat.messages`); n != 1 {
		t.Fatalf("%d messages, want 1", n)
	}
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages`); n != 0 {
		t.Fatalf("%d rows left, want the row settled", n)
	}

	// Had the author cancelled instead, the sent file would have stayed.
	f.exec(t, `INSERT INTO chat.scheduled_messages
		(id, workspace_id, sender_id, target_type, target_id, body_text, body_format, send_at, deliver_at, attachment_ids)
		VALUES ($1, $2, $3, 'channel', $4, 'x', 'v3', '9999-01-01 00:00:00+00', now(), ARRAY[$5::uuid])`,
		row.ID, smWS, smAuthor, smChannel, file)
	if err := f.scheduled.Cancel(f.ctx, row.ID, smAuthor); err != nil || f.keptFor(t, file) != 0 {
		t.Fatalf("cancel after the send: %v, kept %s", err, f.keptFor(t, file))
	}
}

func TestScheduledStorePostgreSQL_RefusesFilesTheSendWouldRefuse(t *testing.T) {
	f := extrasPostgres(t)
	taken := f.file(t, smAuthor, "clean")
	f.schedule(t, domain.ScheduledExtras{AttachmentIDs: []string{taken}})
	elsewhere := f.file(t, smAuthor, "clean")
	f.exec(t, `UPDATE files.attachments SET channel_id = $2 WHERE id = $1`, elsewhere, uuid.NewString())
	heavy := f.file(t, smAuthor, "clean")
	f.exec(t, `UPDATE files.attachments SET size_bytes = $2 WHERE id = $1`, heavy, domain.DefaultMaxMessageAttachmentBytes+1)
	for name, id := range map[string]string{
		"someone else's":           f.file(t, smOther, "clean"),
		"refused by the scan":      f.file(t, smAuthor, "rejected"),
		"another conversation's":   elsewhere,
		"in another scheduled one": taken,
		"over the total size":      heavy,
		"not there":                uuid.NewString(),
	} {
		in := extrasInput(domain.ScheduledExtras{AttachmentIDs: []string{f.file(t, smAuthor, "clean"), id}})
		if _, err := f.scheduled.Schedule(f.ctx, in); !errors.Is(err, domain.ErrNotFound) {
			t.Errorf("%s: %v, want not found", name, err)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages`); n != 1 {
		t.Fatalf("%d rows, want only the first", n)
	}
	if n := f.count(t, `SELECT count(*) FROM files.attachments WHERE draft_expires_at > now() + interval '1 day'`); n != 1 {
		t.Fatalf("%d files kept, want only the first", n)
	}
	in := extrasInput(domain.ScheduledExtras{ParentMessageID: uuid.NewString()})
	if _, err := f.scheduled.Schedule(f.ctx, in); !errors.Is(err, domain.ErrInvalidMessageReference) {
		t.Fatalf("reply to nothing: %v", err)
	}
}

func TestScheduledStorePostgreSQL_EditingKeepsWhatItDoesNotTakeOff(t *testing.T) {
	f := extrasPostgres(t)
	parent := f.say(t, smOther, "pergunta")
	stays, leaves := f.file(t, smAuthor, "clean"), f.file(t, smAuthor, "clean")
	row := f.schedule(t, domain.ScheduledExtras{
		ParentMessageID: parent.ID, AttachmentIDs: []string{stays, leaves}, AcknowledgementRequired: true})
	edit := service.UpdateScheduledMessageInput{ID: row.ID, SenderID: smAuthor, BodyText: "novo", BodyFormat: "v3",
		Priority: domain.MessagePriorityUrgent, SendAt: time.Now().Add(100 * 24 * time.Hour)}

	got, err := f.scheduled.Update(f.ctx, edit)
	if want := "foto.png,foto.png Outra: pergunta ack=true persistent=false"; err != nil || carried(got) != want {
		t.Fatalf("plain edit reads %q (%v)", carried(got), err)
	}
	if kept := f.keptFor(t, stays); kept < 129*24*time.Hour {
		t.Fatalf("file kept for %s after moving the send away", kept)
	}

	edit.RemoveAttachmentIDs, edit.RemoveReference, edit.Priority = []string{leaves}, true, domain.MessagePriorityStandard
	got, err = f.scheduled.Update(f.ctx, edit)
	if want := "foto.png - ack=false persistent=false"; err != nil || carried(got) != want || got.AttachmentIDs[0] != stays {
		t.Fatalf("edit that takes off reads %q (%v)", carried(got), err)
	}
	if f.keptFor(t, leaves) > 0 || f.keptFor(t, stays) <= 0 {
		t.Fatalf("kept: removed %s, remaining %s", f.keptFor(t, leaves), f.keptFor(t, stays))
	}

}

// With nothing left to carry it is a plain row again, which any release sends.
func TestScheduledStorePostgreSQL_TakingEverythingOffLeavesAPlainRow(t *testing.T) {
	f := extrasPostgres(t)
	file := f.file(t, smAuthor, "clean")
	row := f.schedule(t, domain.ScheduledExtras{AttachmentIDs: []string{file}})
	if _, err := f.scheduled.Update(f.ctx, service.UpdateScheduledMessageInput{
		ID: row.ID, SenderID: smAuthor, BodyText: "novo", BodyFormat: "v3",
		SendAt: time.Now().Add(time.Hour), RemoveAttachmentIDs: []string{file}}); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages WHERE deliver_at IS NULL AND send_at < '2100-01-01'`); n != 1 {
		t.Fatal("a row without extras still hides its time in deliver_at")
	}
}

func TestScheduledStorePostgreSQL_CancellingReleasesTheFiles(t *testing.T) {
	f := extrasPostgres(t)
	file := f.file(t, smAuthor, "clean")
	row := f.schedule(t, domain.ScheduledExtras{AttachmentIDs: []string{file}})
	if err := f.scheduled.Cancel(f.ctx, row.ID, smOther); !errors.Is(err, domain.ErrNotFound) || f.keptFor(t, file) <= 0 {
		t.Fatalf("someone else's cancel: %v, kept %s", err, f.keptFor(t, file))
	}
	if err := f.scheduled.Cancel(f.ctx, row.ID, smAuthor); err != nil || f.keptFor(t, file) > 0 {
		t.Fatalf("cancel: %v, kept %s", err, f.keptFor(t, file))
	}
}

func TestScheduledStorePostgreSQL_FailureNamesWhatChanged(t *testing.T) {
	cases := map[string]struct {
		change string
		want   string
	}{
		"the file was refused":    {`UPDATE files.attachments SET status = 'rejected'`, domain.ScheduledFailureAttachment},
		"the message was deleted": {`UPDATE chat.messages SET status = 'deleted', deleted_at = now()`, domain.ScheduledFailureReference},
		"the author left":         {`UPDATE chat.workspace_members SET status = 'left' WHERE user_id = '` + smAuthor + `'`, domain.ScheduledFailureNoAccess},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			f := extrasPostgres(t)
			f.schedule(t, domain.ScheduledExtras{
				ParentMessageID: f.say(t, smOther, "pergunta").ID, AttachmentIDs: []string{f.file(t, smAuthor, "clean")}})
			f.exec(t, tc.change)
			f.due(t)
			f.scheduled.DispatchDue(f.ctx)
			list, err := f.store.ListScheduled(f.ctx, smWS, smAuthor, domain.ScheduledTargetChannel, smChannel)
			if err != nil || len(list) != 1 || list[0].FailureReason != tc.want {
				t.Fatalf("rows %+v (%v), want failed as %s", list, err, tc.want)
			}
		})
	}
}

// During a rollout the previous release's dispatcher still runs, on send_at
// alone; and going back a release must not lose what was written.
func TestScheduledStorePostgreSQL_PreviousReleaseNeverSendsARowWithoutItsExtras(t *testing.T) {
	f := extrasPostgres(t)
	f.schedule(t, domain.ScheduledExtras{AttachmentIDs: []string{f.file(t, smAuthor, "clean")}})
	f.due(t)
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages WHERE send_at <= now()`); n != 0 {
		t.Fatal("the previous release would send a message without its file")
	}
	if _, err := f.pool.Exec(f.ctx, `UPDATE chat.scheduled_messages SET send_at = now()`); err == nil {
		t.Fatal("the previous release's edit went through")
	}
	f.exec(t, readChatMigration(t, "000085_scheduled_message_extras.down.sql"))
	if n := f.count(t, `SELECT count(*) FROM chat.scheduled_messages
		WHERE status = 'failed' AND failure_reason = 'invalid' AND body_text = 'veja' AND send_at <= now()`); n != 1 {
		t.Fatal("the message did not survive the way back")
	}
	f.exec(t, readChatMigration(t, "000085_scheduled_message_extras.up.sql"))
}
