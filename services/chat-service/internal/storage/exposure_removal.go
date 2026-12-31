package storage

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// exposureRemovalBatch bounds the rows one transaction deletes, and with them how
// long it holds the reader's lock.
const exposureRemovalBatch = 500

// RemoveDeletedAccountExposures removes one batch of what a permanently deleted
// account was shown, in every workspace, and returns the conversations it was in.
// None means nothing is left that it could remove. The rule and the barrier
// against writes still running are the database's (migration 000088).
//
// It is one autocommitted statement, so by the time it answers the batch is
// committed: a read counts invalidation may start from what it returns.
func (s *PGXMessageExposureStore) RemoveDeletedAccountExposures(ctx context.Context, userID string) ([]domain.ExposedConversation, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.workspace_id::text, CASE WHEN r.channel_id IS NULL THEN 'dm' ELSE 'channel' END,
		       COALESCE(r.channel_id, r.dm_conversation_id)::text, COALESCE(d.type, 'channel')
		FROM chat.remove_deleted_account_exposures($1, $2) r
		LEFT JOIN chat.dm_conversations d ON d.id = r.dm_conversation_id`, userID, exposureRemovalBatch)
	if err != nil {
		return nil, exposureRemovalError(err)
	}
	conversations, err := scanExposedConversations(rows)
	if err != nil {
		return nil, exposureRemovalError(err)
	}
	return conversations, nil
}

func exposureRemovalError(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "55000" {
		return domain.ErrAccountNotDeleted
	}
	return fmt.Errorf("remove exposures of a deleted account: %w", err)
}

// HasExposures says whether anything a reader was shown is still stored.
func (s *PGXMessageExposureStore) HasExposures(ctx context.Context, userID string) (bool, error) {
	var found bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM chat.message_exposure WHERE user_id = $1)`, userID).Scan(&found); err != nil {
		return false, fmt.Errorf("look for exposures: %w", err)
	}
	return found, nil
}
