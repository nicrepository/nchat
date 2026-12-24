package storage

import (
	"context"
	"errors"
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
	RenewScheduled(ctx context.Context, id, claimToken string, lease time.Duration) (bool, error)
	CompleteScheduled(ctx context.Context, id, claimToken string) error
	FailScheduled(ctx context.Context, id, claimToken, reason string) error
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
}

type PGXScheduledMessageStore struct {
	pool Pool
}

func NewPGXScheduledMessageStore(pool Pool) *PGXScheduledMessageStore {
	return &PGXScheduledMessageStore{pool: pool}
}

const scheduledColumns = `id::text, workspace_id::text, sender_id::text, target_type, target_id::text,
	body_text, body_format, priority, send_at,
	CASE WHEN status = 'sending' AND lease_until <= now() THEN 'scheduled' ELSE status END,
	COALESCE(failure_reason, ''), attempts, COALESCE(claim_token::text, ''),
	created_at, updated_at`

func scanScheduled(row pgx.Row) (domain.ScheduledMessage, error) {
	var m domain.ScheduledMessage
	var format, priority string
	err := row.Scan(&m.ID, &m.WorkspaceID, &m.SenderID, &m.TargetType, &m.TargetID,
		&m.BodyText, &format, &priority, &m.SendAt, &m.Status, &m.FailureReason, &m.Attempts, &m.ClaimToken,
		&m.CreatedAt, &m.UpdatedAt)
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

// CreateScheduled inserts the row only while the author is under MaxPending.
// ponytail: the count and the insert are one statement, not serialized, so two
// concurrent creates at the cap can both pass; the overshoot is bounded by the
// create rate limit and is harmless.
func (s *PGXScheduledMessageStore) CreateScheduled(ctx context.Context, in CreateScheduledInput) (domain.ScheduledMessage, error) {
	m, err := scanScheduled(s.pool.QueryRow(ctx, `
		INSERT INTO chat.scheduled_messages
			(workspace_id, sender_id, target_type, target_id, body_text, body_format, priority, send_at)
		SELECT $1, $2, $3, $4, $5, $6, $7, $8
		WHERE (SELECT count(*) FROM chat.scheduled_messages WHERE sender_id = $2) < $9
		RETURNING `+scheduledColumns,
		in.WorkspaceID, in.SenderID, in.TargetType, in.TargetID, in.BodyText,
		string(in.BodyFormat), string(in.Priority), in.SendAt, in.MaxPending))
	if errors.Is(err, domain.ErrNotFound) {
		return domain.ScheduledMessage{}, domain.ErrScheduledLimit
	}
	return m, err
}

func (s *PGXScheduledMessageStore) ListScheduled(
	ctx context.Context, workspaceID, senderID, targetType, targetID string,
) ([]domain.ScheduledMessage, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+scheduledColumns+`
		FROM chat.scheduled_messages
		WHERE workspace_id = $1 AND sender_id = $2 AND target_type = $3 AND target_id = $4
		ORDER BY send_at, created_at`, workspaceID, senderID, targetType, targetID)
	return collectScheduled(rows, err)
}

func (s *PGXScheduledMessageStore) GetScheduled(ctx context.Context, id, senderID string) (domain.ScheduledMessage, error) {
	return scanScheduled(s.pool.QueryRow(ctx, `SELECT `+scheduledColumns+`
		FROM chat.scheduled_messages WHERE id = $1 AND sender_id = $2`, id, senderID))
}

// UpdateScheduled rewrites a row the dispatcher is not holding. A failed row
// becomes scheduled again: editing or rescheduling it is how its author retries.
func (s *PGXScheduledMessageStore) UpdateScheduled(ctx context.Context, in UpdateScheduledInput) (domain.ScheduledMessage, error) {
	m, err := scanScheduled(s.pool.QueryRow(ctx, `
		UPDATE chat.scheduled_messages
		SET body_text = $3, body_format = $4, priority = $5, send_at = $6,
		    status = 'scheduled', failure_reason = NULL, attempts = 0, lease_until = NULL, claim_token = NULL,
		    updated_at = now()
		WHERE id = $1 AND sender_id = $2 AND NOT (status = 'sending' AND lease_until > now())
		RETURNING `+scheduledColumns,
		in.ID, in.SenderID, in.BodyText, string(in.BodyFormat), string(in.Priority), in.SendAt))
	if errors.Is(err, domain.ErrNotFound) {
		return domain.ScheduledMessage{}, s.missingOrSending(ctx, in.ID, in.SenderID)
	}
	return m, err
}

func (s *PGXScheduledMessageStore) DeleteScheduled(ctx context.Context, id, senderID string) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM chat.scheduled_messages
		WHERE id = $1 AND sender_id = $2 AND NOT (status = 'sending' AND lease_until > now())`, id, senderID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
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
		    claim_token = gen_random_uuid(), updated_at = now()
		WHERE id IN (
			SELECT id FROM chat.scheduled_messages
			WHERE send_at <= now()
			  AND (status = 'scheduled' OR (status = 'sending' AND lease_until < now()))
			ORDER BY send_at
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
		    attempts = attempts + 1, claim_token = gen_random_uuid(), updated_at = now()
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
func (s *PGXScheduledMessageStore) RenewScheduled(ctx context.Context, id, claimToken string, lease time.Duration) (bool, error) {
	tag, err := s.pool.Exec(ctx, `UPDATE chat.scheduled_messages
		SET lease_until = now() + make_interval(secs => $3)
		WHERE id = $1 AND claim_token = $2 AND status = 'sending' AND lease_until > now()`,
		id, claimToken, lease.Seconds())
	return err == nil && tag.RowsAffected() == 1, err
}

// CompleteScheduled forgets a delivered row: the message itself is the record.
// Only the current claim settles it.
func (s *PGXScheduledMessageStore) CompleteScheduled(ctx context.Context, id, claimToken string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM chat.scheduled_messages WHERE id = $1 AND claim_token = $2`, id, claimToken)
	return err
}

func (s *PGXScheduledMessageStore) FailScheduled(ctx context.Context, id, claimToken, reason string) error {
	_, err := s.pool.Exec(ctx, `UPDATE chat.scheduled_messages
		SET status = 'failed', failure_reason = $3, lease_until = NULL, claim_token = NULL, updated_at = now()
		WHERE id = $1 AND claim_token = $2`, id, claimToken, reason)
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
