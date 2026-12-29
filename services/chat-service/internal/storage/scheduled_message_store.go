package storage

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// ScheduledMessageStore keeps the scheduled messages of issue #1367. Every
// method that an author reaches is scoped by sender_id: an id that belongs to
// someone else reads as not found.
type ScheduledMessageStore interface {
	CreateScheduled(ctx context.Context, in CreateScheduledInput) (domain.ScheduledMessage, error)
	ListScheduled(ctx context.Context, workspaceID, senderID, targetType, targetID string) ([]domain.ScheduledMessage, error)
	GetScheduled(ctx context.Context, id, senderID string) (domain.ScheduledMessage, error)
	UpdateScheduled(ctx context.Context, in UpdateScheduledInput) (domain.ScheduledMessage, error)
	DeleteScheduled(ctx context.Context, id, senderID string) error
	ClaimDueScheduled(ctx context.Context, limit int, lease time.Duration) ([]domain.ScheduledMessage, error)
	ClaimScheduledNow(ctx context.Context, id, senderID string, lease time.Duration) (domain.ScheduledMessage, error)
	RenewScheduled(ctx context.Context, id, claimID string, lease time.Duration) (bool, error)
	CompleteScheduled(ctx context.Context, id, claimID string) error
	FailScheduled(ctx context.Context, id, claimID, reason string) error
	SenderActive(ctx context.Context, senderID string) (bool, error)
}

type CreateScheduledInput struct {
	WorkspaceID string
	SenderID    string
	TargetType  string
	TargetID    string
	BodyText    string
	BodyFormat  domain.MessageBodyFormat
	Priority    domain.MessagePriority
	SendAt      time.Time
	domain.ScheduledExtras
	// MaxAttachmentBytes bounds the files' total size, as on a send.
	MaxAttachmentBytes int64
	// KeepAttachmentsUntil is how long the files wait for this message.
	KeepAttachmentsUntil time.Time
	// MaxPending is the most rows the author may have waiting (scheduled,
	// sending or failed) across the workspace; one more is ErrConflict.
	MaxPending int
}

type UpdateScheduledInput struct {
	ID         string
	SenderID   string
	BodyText   string
	BodyFormat domain.MessageBodyFormat
	Priority   domain.MessagePriority
	SendAt     time.Time
	// What the message still carries: attachments it had and no longer names
	// here are released.
	domain.ScheduledExtras
	KeepAttachmentsUntil time.Time
}

type PGXScheduledMessageStore struct {
	pool Pool
}

func NewPGXScheduledMessageStore(pool Pool) *PGXScheduledMessageStore {
	return &PGXScheduledMessageStore{pool: pool}
}

const scheduledColumns = `id::text, workspace_id::text, sender_id::text, target_type, target_id::text,
	body_text, body_format, priority, COALESCE(deliver_at, send_at),
	CASE WHEN status = 'sending' AND lease_until <= now() THEN 'scheduled' ELSE status END,
	COALESCE(failure_reason, ''), attempts, COALESCE(claim_id::text, ''),
	created_at, updated_at,
	COALESCE(parent_message_id::text, ''), COALESCE(referenced_message_id::text, ''),
	attachment_ids::text[], acknowledgement_required, persistent_notifications`

// scheduledTimes writes the time in $param. A row with extras keeps it in
// deliver_at, under a send_at that never comes due, so that the dispatcher of a
// release that does not know the extras leaves the row alone (migration 000085).
func scheduledTimes(e domain.ScheduledExtras, param string) (sendAt, deliverAt string) {
	if e.Any() {
		return `TIMESTAMPTZ '9999-01-01 00:00:00+00'`, param + `::timestamptz`
	}
	return param + `::timestamptz`, `NULL::timestamptz`
}

// releaseScheduledAttachments hands files back to file-service, which expires
// them like any abandoned draft. A file already on a message (a send that
// crashed before settling its row) or held by another scheduled message stays.
func releaseScheduledAttachments(ids, sender, scheduledID string) string {
	return `
		UPDATE files.attachments a
		SET draft_expires_at = now(), updated_at = now()
		WHERE a.id IN (` + ids + `)
		  AND a.uploader_id = ` + sender + `::uuid
		  AND a.draft_expires_at IS NOT NULL
		  AND NOT EXISTS (SELECT 1 FROM chat.message_attachments ma WHERE ma.attachment_id = a.id)
		  AND NOT EXISTS (
			SELECT 1 FROM chat.scheduled_messages other
			WHERE other.sender_id = ` + sender + `::uuid AND other.id <> ` + scheduledID + `::uuid
			  AND a.id = ANY(other.attachment_ids))`
}

func scanScheduled(row pgx.Row) (domain.ScheduledMessage, error) {
	var m domain.ScheduledMessage
	var format, priority string
	err := row.Scan(&m.ID, &m.WorkspaceID, &m.SenderID, &m.TargetType, &m.TargetID,
		&m.BodyText, &format, &priority, &m.SendAt, &m.Status, &m.FailureReason, &m.Attempts, &m.ClaimID,
		&m.CreatedAt, &m.UpdatedAt,
		&m.ParentMessageID, &m.ReferencedMessageID, &m.AttachmentIDs,
		&m.AcknowledgementRequired, &m.PersistentNotifications)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ScheduledMessage{}, domain.ErrNotFound
	}
	m.BodyFormat, m.Priority = domain.MessageBodyFormat(format), domain.MessagePriority(priority)
	return m, err
}

func collectScheduled(rows pgx.Rows, err error) ([]domain.ScheduledMessage, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.ScheduledMessage{}
	for rows.Next() {
		m, err := scanScheduled(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// CreateScheduled inserts the row only while the author is under MaxPending and
// every attachment is one a send would accept from them here (the rules of
// createMessageQuery's authorized_attachments) and waits for no other scheduled
// message. The files are then kept until KeepAttachmentsUntil, in the same
// statement: a scheduled message never exists with files about to expire.
// ponytail: the count and the insert are one statement, not serialized, so two
// concurrent creates at the cap can both pass; the overshoot is bounded by the
// create rate limit and is harmless.
func (s *PGXScheduledMessageStore) CreateScheduled(ctx context.Context, in CreateScheduledInput) (domain.ScheduledMessage, error) {
	sendAt, deliverAt := scheduledTimes(in.ScheduledExtras, "$8")
	m, err := scanScheduled(s.pool.QueryRow(ctx, `
		WITH files_wanted AS (
			SELECT id::uuid AS id FROM unnest($10::text[]) AS ids(id)
		), files_ok AS MATERIALIZED (
			SELECT a.id, a.size_bytes
			FROM files_wanted
			JOIN files.attachments a ON a.id = files_wanted.id
			WHERE a.workspace_id = $1::uuid
			  AND a.channel_id IS NOT DISTINCT FROM (CASE WHEN $3::text = 'channel' THEN $4::uuid END)
			  AND a.conversation_id IS NOT DISTINCT FROM (CASE WHEN $3::text = 'dm' THEN $4::uuid END)
			  AND a.uploader_id = $2::uuid
			  AND a.status IN ('pending_scan', 'clean')
			  AND a.deleted_at IS NULL
			  AND NOT EXISTS (SELECT 1 FROM chat.message_attachments ma WHERE ma.attachment_id = a.id)
			  AND NOT EXISTS (
				SELECT 1 FROM chat.scheduled_messages other
				WHERE other.sender_id = $2::uuid AND a.id = ANY(other.attachment_ids))
			FOR UPDATE OF a
		), created AS (
			INSERT INTO chat.scheduled_messages
				(workspace_id, sender_id, target_type, target_id, body_text, body_format, priority,
				 send_at, deliver_at, attachment_ids, parent_message_id, referenced_message_id,
				 acknowledgement_required, persistent_notifications)
			SELECT $1::uuid, $2::uuid, $3::text, $4::uuid, $5, $6, $7, `+sendAt+`, `+deliverAt+`,
				$10::text[]::uuid[], $11::uuid, $12::uuid, $13, $14
			WHERE (SELECT count(*) FROM chat.scheduled_messages WHERE sender_id = $2::uuid) < $9
			  AND (SELECT count(*) FROM files_ok) = (SELECT count(*) FROM files_wanted)
			  AND (SELECT COALESCE(sum(size_bytes), 0) FROM files_ok) <= $15::bigint
			RETURNING *
		), kept AS (
			UPDATE files.attachments a
			SET draft_expires_at = $16, updated_at = now()
			WHERE a.id IN (SELECT id FROM files_ok) AND EXISTS (SELECT 1 FROM created)
		)
		SELECT `+scheduledColumns+` FROM created`,
		in.WorkspaceID, in.SenderID, in.TargetType, in.TargetID, in.BodyText,
		string(in.BodyFormat), string(in.Priority), in.SendAt, in.MaxPending,
		attachmentIDsParam(in.AttachmentIDs), nullableUUID(in.ParentMessageID), nullableUUID(in.ReferencedMessageID),
		in.AcknowledgementRequired, in.PersistentNotifications, in.MaxAttachmentBytes, in.KeepAttachmentsUntil))
	if errors.Is(err, domain.ErrNotFound) {
		return domain.ScheduledMessage{}, s.limitOrMissing(ctx, in)
	}
	return s.describeOne(ctx, m, err)
}

// attachmentIDsParam is never NULL: the column is not, and = ANY(NULL) is no answer.
func attachmentIDsParam(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// limitOrMissing tells "you have too many waiting" from "one of these files
// cannot be sent here by you", which reads as not found, as it does on a send.
func (s *PGXScheduledMessageStore) limitOrMissing(ctx context.Context, in CreateScheduledInput) error {
	var full bool
	err := s.pool.QueryRow(ctx, `SELECT count(*) >= $2 FROM chat.scheduled_messages WHERE sender_id = $1`,
		in.SenderID, in.MaxPending).Scan(&full)
	switch {
	case err != nil:
		return err
	case full:
		return domain.ErrScheduledLimit
	}
	return domain.ErrNotFound
}

func (s *PGXScheduledMessageStore) ListScheduled(
	ctx context.Context, workspaceID, senderID, targetType, targetID string,
) ([]domain.ScheduledMessage, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+scheduledColumns+`
		FROM chat.scheduled_messages
		WHERE workspace_id = $1 AND sender_id = $2 AND target_type = $3 AND target_id = $4
		ORDER BY COALESCE(deliver_at, send_at), created_at`, workspaceID, senderID, targetType, targetID)
	list, err := collectScheduled(rows, err)
	if err != nil {
		return nil, err
	}
	return list, s.describe(ctx, workspaceID, senderID, list)
}

// describe fills what each message carries, for its author to recognize: the
// files, and the messages it answers or quotes as the author may read them now.
func (s *PGXScheduledMessageStore) describe(
	ctx context.Context, workspaceID, senderID string, list []domain.ScheduledMessage,
) error {
	var fileIDs, messageIDs []string
	for _, m := range list {
		fileIDs = append(fileIDs, m.AttachmentIDs...)
		messageIDs = append(messageIDs, m.ParentMessageID, m.ReferencedMessageID)
	}
	slices.Sort(messageIDs)
	messageIDs = slices.DeleteFunc(slices.Compact(messageIDs), func(id string) bool { return id == "" })
	files, err := s.scheduledFiles(ctx, senderID, fileIDs)
	if err != nil {
		return err
	}
	messages, err := NewPGXMessageStore(s.pool).ResolveMessageReferences(ctx, workspaceID, senderID, messageIDs)
	if err != nil {
		return err
	}
	for i := range list {
		m := &list[i]
		m.Attachments = scheduledFilesOf(files, m.AttachmentIDs)
		m.Parent = scheduledReference(messages, m.ParentMessageID)
		m.Referenced = scheduledReference(messages, m.ReferencedMessageID)
	}
	return nil
}

func (s *PGXScheduledMessageStore) describeOne(
	ctx context.Context, m domain.ScheduledMessage, err error,
) (domain.ScheduledMessage, error) {
	if err != nil {
		return domain.ScheduledMessage{}, err
	}
	one := []domain.ScheduledMessage{m}
	err = s.describe(ctx, m.WorkspaceID, m.SenderID, one)
	return one[0], err
}

// scheduledFilesOf keeps the author's order and leaves out what is gone.
func scheduledFilesOf(files map[string]domain.MessageAttachment, ids []string) []domain.MessageAttachment {
	var out []domain.MessageAttachment
	for _, id := range ids {
		if file, ok := files[id]; ok {
			out = append(out, file)
		}
	}
	return out
}

func scheduledReference(messages map[string]domain.MessageReference, id string) *domain.MessageReference {
	if id == "" {
		return nil
	}
	ref := messages[id] // the zero value reads as not available
	return &ref
}

func (s *PGXScheduledMessageStore) scheduledFiles(
	ctx context.Context, senderID string, ids []string,
) (map[string]domain.MessageAttachment, error) {
	files := make(map[string]domain.MessageAttachment, len(ids))
	if len(ids) == 0 {
		return files, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT a.id::text, a.original_filename, COALESCE(NULLIF(a.detected_mime, ''), a.declared_mime),
		       a.size_bytes, a.status, a.preview_status,
		       COALESCE(a.audio_kind, ''), COALESCE(a.declared_duration_ms, 0)
		FROM files.attachments a
		WHERE a.id = ANY($1::text[]::uuid[]) AND a.uploader_id = $2::uuid AND a.deleted_at IS NULL`, ids, senderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var f domain.MessageAttachment
		if err := rows.Scan(&f.ID, &f.Filename, &f.ContentType, &f.SizeBytes, &f.Status, &f.PreviewStatus,
			&f.AudioKind, &f.DurationMs); err != nil {
			return nil, err
		}
		files[f.ID] = f
	}
	return files, rows.Err()
}

func (s *PGXScheduledMessageStore) GetScheduled(ctx context.Context, id, senderID string) (domain.ScheduledMessage, error) {
	return scanScheduled(s.pool.QueryRow(ctx, `SELECT `+scheduledColumns+`
		FROM chat.scheduled_messages WHERE id = $1 AND sender_id = $2`, id, senderID))
}

// UpdateScheduled rewrites a row the dispatcher is not holding. A failed row
// becomes scheduled again: editing or rescheduling it is how its author retries.
// The files it still carries are kept for the new time; the others are released.
func (s *PGXScheduledMessageStore) UpdateScheduled(ctx context.Context, in UpdateScheduledInput) (domain.ScheduledMessage, error) {
	sendAt, deliverAt := scheduledTimes(in.ScheduledExtras, "$6")
	m, err := scanScheduled(s.pool.QueryRow(ctx, `
		WITH before AS (
			SELECT unnest(attachment_ids) AS file_id FROM chat.scheduled_messages
			WHERE id = $1::uuid AND sender_id = $2::uuid
		), updated AS (
			UPDATE chat.scheduled_messages
			SET body_text = $3, body_format = $4, priority = $5, send_at = `+sendAt+`, deliver_at = `+deliverAt+`,
			    attachment_ids = $7::text[]::uuid[], parent_message_id = $8::uuid, referenced_message_id = $9::uuid,
			    acknowledgement_required = $10, persistent_notifications = $11,
			    status = 'scheduled', failure_reason = NULL, attempts = 0, lease_until = NULL, claim_id = NULL,
			    updated_at = now()
			WHERE id = $1::uuid AND sender_id = $2::uuid AND NOT (status = 'sending' AND lease_until > now())
			RETURNING *
		), kept AS (
			UPDATE files.attachments a
			SET draft_expires_at = $12, updated_at = now()
			WHERE a.id = ANY($7::text[]::uuid[]) AND a.uploader_id = $2::uuid
			  AND a.draft_expires_at IS NOT NULL AND EXISTS (SELECT 1 FROM updated)
		), released AS (`+releaseScheduledAttachments(
		`SELECT file_id FROM before WHERE file_id <> ALL($7::text[]::uuid[]) AND EXISTS (SELECT 1 FROM updated)`,
		"$2", "$1")+`
		)
		SELECT `+scheduledColumns+` FROM updated`,
		in.ID, in.SenderID, in.BodyText, string(in.BodyFormat), string(in.Priority), in.SendAt,
		attachmentIDsParam(in.AttachmentIDs), nullableUUID(in.ParentMessageID), nullableUUID(in.ReferencedMessageID),
		in.AcknowledgementRequired, in.PersistentNotifications, in.KeepAttachmentsUntil))
	if errors.Is(err, domain.ErrNotFound) {
		return domain.ScheduledMessage{}, s.missingOrSending(ctx, in.ID, in.SenderID)
	}
	return s.describeOne(ctx, m, err)
}

// DeleteScheduled cancels a message and releases its files.
func (s *PGXScheduledMessageStore) DeleteScheduled(ctx context.Context, id, senderID string) error {
	var deleted int
	err := s.pool.QueryRow(ctx, `
		WITH deleted AS (
			DELETE FROM chat.scheduled_messages
			WHERE id = $1::uuid AND sender_id = $2::uuid AND NOT (status = 'sending' AND lease_until > now())
			RETURNING attachment_ids
		), released AS (`+releaseScheduledAttachments(`SELECT unnest(attachment_ids) FROM deleted`, "$2", "$1")+`
		)
		SELECT count(*) FROM deleted`, id, senderID).Scan(&deleted)
	if err != nil {
		return err
	}
	if deleted == 0 {
		return s.missingOrSending(ctx, id, senderID)
	}
	return nil
}

// missingOrSending tells "not yours or gone" (not found) from "being sent right
// now" (conflict), so the client can say the right thing. A row whose lease ran
// out (its sender died, or an immediate send failed transiently) is no longer
// being sent: it reads as scheduled and can be edited, cancelled or sent again.
func (s *PGXScheduledMessageStore) missingOrSending(ctx context.Context, id, senderID string) error {
	if _, err := s.GetScheduled(ctx, id, senderID); err != nil {
		return err
	}
	return domain.ErrScheduledSending
}

// ClaimDueScheduled leases due rows, and rows whose lease ran out (a replica
// that died mid-send), to this caller. SKIP LOCKED keeps two replicas from
// claiming the same row.
func (s *PGXScheduledMessageStore) ClaimDueScheduled(
	ctx context.Context, limit int, lease time.Duration,
) ([]domain.ScheduledMessage, error) {
	rows, err := s.pool.Query(ctx, `
		UPDATE chat.scheduled_messages
		SET status = 'sending', lease_until = now() + make_interval(secs => $2), attempts = attempts + 1,
		    claim_id = gen_random_uuid(), updated_at = now()
		WHERE id IN (
			SELECT id FROM chat.scheduled_messages
			WHERE COALESCE(deliver_at, send_at) <= now()
			  AND (status = 'scheduled' OR (status = 'sending' AND lease_until < now()))
			ORDER BY COALESCE(deliver_at, send_at)
			LIMIT $1
			FOR UPDATE SKIP LOCKED)
		RETURNING `+scheduledColumns, limit, lease.Seconds())
	return collectScheduled(rows, err)
}

// ClaimScheduledNow leases one of the author's rows for an immediate send,
// whatever its send_at.
func (s *PGXScheduledMessageStore) ClaimScheduledNow(
	ctx context.Context, id, senderID string, lease time.Duration,
) (domain.ScheduledMessage, error) {
	m, err := scanScheduled(s.pool.QueryRow(ctx, `
		UPDATE chat.scheduled_messages
		SET status = 'sending', failure_reason = NULL, lease_until = now() + make_interval(secs => $3),
		    attempts = attempts + 1, claim_id = gen_random_uuid(), updated_at = now()
		WHERE id = $1 AND sender_id = $2 AND NOT (status = 'sending' AND lease_until > now())
		RETURNING `+scheduledColumns, id, senderID, lease.Seconds()))
	if errors.Is(err, domain.ErrNotFound) {
		return domain.ScheduledMessage{}, s.missingOrSending(ctx, id, senderID)
	}
	return m, err
}

// RenewScheduled extends a claim that is still this caller's and still live.
// False means the claim is gone (its lease ran out, the author edited or
// cancelled the row, or another claim took it): the caller must not send.
func (s *PGXScheduledMessageStore) RenewScheduled(ctx context.Context, id, claimID string, lease time.Duration) (bool, error) {
	tag, err := s.pool.Exec(ctx, `UPDATE chat.scheduled_messages
		SET lease_until = now() + make_interval(secs => $3)
		WHERE id = $1 AND claim_id = $2 AND status = 'sending' AND lease_until > now()`,
		id, claimID, lease.Seconds())
	return err == nil && tag.RowsAffected() == 1, err
}

// CompleteScheduled forgets a delivered row: the message itself is the record.
// Only the current claim settles it.
func (s *PGXScheduledMessageStore) CompleteScheduled(ctx context.Context, id, claimID string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM chat.scheduled_messages WHERE id = $1 AND claim_id = $2`, id, claimID)
	return err
}

func (s *PGXScheduledMessageStore) FailScheduled(ctx context.Context, id, claimID, reason string) error {
	_, err := s.pool.Exec(ctx, `UPDATE chat.scheduled_messages
		SET status = 'failed', failure_reason = $3, lease_until = NULL, claim_id = NULL, updated_at = now()
		WHERE id = $1 AND claim_id = $2`, id, claimID, reason)
	return err
}

// SenderActive is the author's account as the auth service last wrote it: a
// suspended or deleted person sends nothing, scheduled or not.
func (s *PGXScheduledMessageStore) SenderActive(ctx context.Context, senderID string) (bool, error) {
	var active bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM auth.users
		WHERE id = $1 AND status = 'active' AND deleted_at IS NULL)`, senderID).Scan(&active)
	return active, err
}
