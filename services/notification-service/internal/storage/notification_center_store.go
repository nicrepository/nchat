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

const relevantNotificationOutboxWhere = `
	o.workspace_id = $1::uuid
	AND o.recipient_user_id = $2::uuid
	AND o.status <> 'suppressed'
	AND o.origin = 'live'
	AND o.kind <> 'channel_message'`

const unreadNotificationWhere = relevantNotificationOutboxWhere + `
	AND o.read_at IS NULL
	AND NOT ` + alreadyReadProjection

// authorizedNotificationContent mirrors presentationProjection's visibility and
// suspension rules so deleted/malicious messages or conversations the user lost
// access to never expose sender identity or body previews.
const authorizedNotificationContent = `
	m.id IS NOT NULL
	AND w.status = 'active'
	AND wm.status = 'active'
	AND ru.status = 'active'
	AND ru.deleted_at IS NULL
	AND m.kind = 'user'
	AND m.status = 'active'
	AND m.deleted_at IS NULL
	AND m.link_safety_state <> 'malicious'
	AND (
		(m.channel_id IS NOT NULL AND c.status = 'active'
		 AND chat.channel_visible_to_user(m.channel_id, o.recipient_user_id))
		OR (m.dm_conversation_id IS NOT NULL AND d.status = 'active' AND EXISTS (
			SELECT 1 FROM chat.dm_members dm
			WHERE dm.conversation_id = m.dm_conversation_id
			  AND dm.user_id = o.recipient_user_id
			  AND dm.status = 'active'
		))
	)`

const notificationSummaryQuery = `
	SELECT
		count(*)::int,
		count(*) FILTER (WHERE o.priority = 'high')::int,
		count(*) FILTER (WHERE o.priority = 'normal')::int,
		count(*) FILTER (WHERE o.priority = 'low')::int
	FROM chat.notification_outbox o
	WHERE ` + unreadNotificationWhere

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
		CASE
			WHEN o.read_at IS NOT NULL THEN o.read_at
			WHEN ` + alreadyReadProjection + ` THEN o.occurred_at
			ELSE NULL
		END,
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN m.sender_id::text ELSE '' END, ''),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN left(COALESCE(su.display_name, mwo.integration_name, ''), ` + presentationNameChars + `) ELSE '' END, ''),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN COALESCE(NULLIF(su.avatar_url, ''), mwo.integration_avatar_url, '') ELSE '' END, ''),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN CASE
			WHEN m.channel_id IS NOT NULL THEN '#' || left(c.display_name, ` + presentationNameChars + `)
			WHEN d.type = 'group' THEN left(COALESCE(d.title, ''), ` + presentationTitleChars + `)
			ELSE ''
		END ELSE '' END, ''),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN COALESCE(d.type = 'group', false) ELSE false END, false),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN left(m.body_text, ` + presentationBodyChars + `) ELSE '' END, ''),
		COALESCE(CASE WHEN ` + authorizedNotificationContent + ` THEN EXISTS (
			SELECT 1 FROM chat.message_attachments ma
			WHERE ma.message_id = m.id
		) ELSE false END, false),
		COALESCE(m.deleted_at IS NOT NULL OR m.status = 'deleted' OR m.link_safety_state = 'malicious', false)
	FROM chat.notification_outbox o
	LEFT JOIN chat.messages m
	  ON m.id = o.message_id
	 AND m.workspace_id = o.workspace_id
	LEFT JOIN chat.workspaces w
	  ON w.id = m.workspace_id
	LEFT JOIN chat.workspace_members wm
	  ON wm.workspace_id = m.workspace_id
	 AND wm.user_id = o.recipient_user_id
	LEFT JOIN auth.users ru
	  ON ru.id = o.recipient_user_id
	LEFT JOIN auth.users su
	  ON su.id = m.sender_id
	LEFT JOIN chat.message_webhook_origins mwo
	  ON mwo.message_id = m.id
	LEFT JOIN chat.channels c
	  ON c.id = m.channel_id
	 AND c.workspace_id = m.workspace_id
	LEFT JOIN chat.dm_conversations d
	  ON d.id = m.dm_conversation_id
	 AND d.workspace_id = m.workspace_id
	WHERE ` + relevantNotificationOutboxWhere

const markNotificationReadQuery = `
	UPDATE chat.notification_outbox
	SET read_at = COALESCE(read_at, now()),
	    updated_at = now()
	WHERE id = $3::uuid
	  AND ` + relevantNotificationWhere + `
	RETURNING id::text`

const markAllNotificationsReadQuery = `
	UPDATE chat.notification_outbox o
	SET read_at = now(),
	    updated_at = now()
	WHERE ` + relevantNotificationOutboxWhere + `
	  AND o.read_at IS NULL`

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
		query += "\n\t  AND o.read_at IS NULL\n\t  AND NOT " + alreadyReadProjection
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
	var rawBody string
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
		&item.SenderID,
		&item.SenderDisplayName,
		&item.SenderAvatarURL,
		&item.ConversationName,
		&item.IsGroupDM,
		&rawBody,
		&item.HasAttachments,
		&item.MessageRemoved,
	)
	if err != nil {
		return domain.NotificationItem{}, err
	}
	item.ReadAt = readAt
	item.SenderDisplayName = domain.SanitizeNotificationPreview(item.SenderDisplayName, 100)
	item.ConversationName = domain.SanitizeNotificationPreview(item.ConversationName, 120)
	item.BodyPreview = domain.SanitizeNotificationPreview(rawBody, domain.MaxNotificationPreviewRunes)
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
