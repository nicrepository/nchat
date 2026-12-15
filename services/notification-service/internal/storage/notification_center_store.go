package storage

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
)

// NotificationCenterStore persists and queries Notification Center read state
// backed by chat.notification_outbox (issue #796).
type NotificationCenterStore interface {
	Summary(ctx context.Context, principal domain.Principal) (domain.NotificationSummary, error)
	List(ctx context.Context, principal domain.Principal, limit int, unreadOnly bool) ([]domain.NotificationItem, error)
	MarkRead(ctx context.Context, principal domain.Principal, notificationID string) (domain.NotificationSummary, error)
	MarkAllRead(ctx context.Context, principal domain.Principal) (int64, domain.NotificationSummary, error)
}

// PGXNotificationCenterStore implements NotificationCenterStore over a pgx pool.
type PGXNotificationCenterStore struct {
	pool Pool
}

var _ NotificationCenterStore = (*PGXNotificationCenterStore)(nil)

// NewPGXNotificationCenterStore builds a Notification Center store on pool.
func NewPGXNotificationCenterStore(pool Pool) *PGXNotificationCenterStore {
	return &PGXNotificationCenterStore{pool: pool}
}

const relevantNotificationWhere = `
	workspace_id = $1::uuid
	AND recipient_user_id = $2::uuid
	AND status <> 'suppressed'
	AND origin = 'live'
	AND kind <> 'channel_message'`

const notificationSummaryQuery = `
	SELECT
		count(*)::int,
		count(*) FILTER (WHERE priority = 'high')::int,
		count(*) FILTER (WHERE priority = 'normal')::int,
		count(*) FILTER (WHERE priority = 'low')::int
	FROM chat.notification_outbox
	WHERE ` + relevantNotificationWhere + `
	  AND read_at IS NULL`

const notificationListBaseQuery = `
	SELECT
		o.id::text,
		o.kind,
		o.priority,
		o.source_type,
		o.message_id::text,
		COALESCE(m.channel_id::text, ''),
		COALESCE(m.dm_conversation_id::text, ''),
		o.occurred_at,
		o.read_at
	FROM chat.notification_outbox o
	LEFT JOIN chat.messages m
	  ON m.id = o.message_id
	 AND m.workspace_id = o.workspace_id
	WHERE o.workspace_id = $1::uuid
	  AND o.recipient_user_id = $2::uuid
	  AND o.status <> 'suppressed'
	  AND o.origin = 'live'
	  AND o.kind <> 'channel_message'`

const markNotificationReadQuery = `
	UPDATE chat.notification_outbox
	SET read_at = COALESCE(read_at, now()),
	    updated_at = now()
	WHERE id = $3::uuid
	  AND ` + relevantNotificationWhere + `
	RETURNING id::text`

const markAllNotificationsReadQuery = `
	UPDATE chat.notification_outbox
	SET read_at = now(),
	    updated_at = now()
	WHERE ` + relevantNotificationWhere + `
	  AND read_at IS NULL`

// Summary returns the authoritative unread count and priority breakdown for principal.
func (s *PGXNotificationCenterStore) Summary(
	ctx context.Context, principal domain.Principal,
) (domain.NotificationSummary, error) {
	var summary domain.NotificationSummary
	err := s.pool.QueryRow(ctx, notificationSummaryQuery, principal.WorkspaceID, principal.UserID).Scan(
		&summary.UnreadCount,
		&summary.ByPriority.High,
		&summary.ByPriority.Normal,
		&summary.ByPriority.Low,
	)
	if err != nil {
		return domain.NotificationSummary{}, fmt.Errorf("query notification summary: %w", err)
	}
	return summary, nil
}

// List returns the principal's newest relevant notifications, bounded by limit.
func (s *PGXNotificationCenterStore) List(
	ctx context.Context, principal domain.Principal, limit int, unreadOnly bool,
) ([]domain.NotificationItem, error) {
	query := notificationListBaseQuery
	if unreadOnly {
		query += "\n\t  AND o.read_at IS NULL"
	}
	query += "\n\tORDER BY o.occurred_at DESC, o.id DESC\n\tLIMIT $3"

	rows, err := s.pool.Query(ctx, query, principal.WorkspaceID, principal.UserID, limit)
	if err != nil {
		return nil, fmt.Errorf("list notifications: %w", err)
	}
	defer rows.Close()

	items := make([]domain.NotificationItem, 0)
	for rows.Next() {
		item, scanErr := scanNotificationItem(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan notification item: %w", scanErr)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate notification items: %w", err)
	}
	return items, nil
}

func scanNotificationItem(row pgx.Row) (domain.NotificationItem, error) {
	var item domain.NotificationItem
	var readAt *time.Time
	err := row.Scan(
		&item.ID,
		&item.Kind,
		&item.Priority,
		&item.SourceType,
		&item.MessageID,
		&item.ChannelID,
		&item.DMConversationID,
		&item.OccurredAt,
		&readAt,
	)
	if err != nil {
		return domain.NotificationItem{}, err
	}
	item.ReadAt = readAt
	return item, nil
}

// MarkRead marks a single notification owned by principal as read and returns the
// refreshed summary.
func (s *PGXNotificationCenterStore) MarkRead(
	ctx context.Context, principal domain.Principal, notificationID string,
) (domain.NotificationSummary, error) {
	var updatedID string
	err := s.pool.QueryRow(ctx, markNotificationReadQuery,
		principal.WorkspaceID, principal.UserID, notificationID,
	).Scan(&updatedID)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.NotificationSummary{}, domain.ErrNotificationNotFound
	}
	if err != nil {
		return domain.NotificationSummary{}, fmt.Errorf("mark notification read: %w", err)
	}
	return s.Summary(ctx, principal)
}

// MarkAllRead marks all unread relevant notifications owned by principal as read
// and returns the number updated plus the refreshed summary.
func (s *PGXNotificationCenterStore) MarkAllRead(
	ctx context.Context, principal domain.Principal,
) (int64, domain.NotificationSummary, error) {
	tag, err := s.pool.Exec(ctx, markAllNotificationsReadQuery, principal.WorkspaceID, principal.UserID)
	if err != nil {
		return 0, domain.NotificationSummary{}, fmt.Errorf("mark all notifications read: %w", err)
	}
	summary, err := s.Summary(ctx, principal)
	if err != nil {
		return 0, domain.NotificationSummary{}, err
	}
	return tag.RowsAffected(), summary, nil
}
