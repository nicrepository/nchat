package storage

import (
	"context"
	"fmt"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// PGXMessageExposureStore records which messages were individually exposed on a
// reader's screen (issue #1364, migration 000086): one bitmap per reader,
// conversation and block of 256 sequences. It is the table's only writer. It
// neither reads nor moves a read claim, and no read claim ever becomes a row here.
//
// The statement that writes is the one that decides: access, the workspace's
// policy, the session and the access context (#1226) are all checked in it. Its
// caller is POST …/exposures, which exists only while the capability is open. The
// capability is not enough: the database's own gate (chat/000089, E7) has to be
// open and the reader informed, here and again in a trigger no writer can skip.
type PGXMessageExposureStore struct {
	pool Pool
}

func NewPGXMessageExposureStore(pool Pool) *PGXMessageExposureStore {
	return &PGXMessageExposureStore{pool: pool}
}

// exposureMinute is the whole minute an instant falls in. floor, because a cast
// alone rounds: from second 30 on it would answer the next minute.
func exposureMinute(instant string) string {
	return `floor(extract(epoch FROM ` + instant + `) / 60)::int`
}

// recordExposuresQuery authorizes, resolves and stores in one statement.
// $1 workspace, $2 reader, $3 conversation, $4 message ids, $5 session, $6 the
// access context the exposures happened under.
//
// current is authorized once more narrowly: the session is live, the policy has
// receipts in this type of conversation, and $6 is the context the reader would
// be given now. It is one snapshot (decision T-2): a write that started before a
// revocation committed may finish, and none that starts after it is accepted.
//
// authorized is empty while the collection gate is closed: the same 404 as a server
// without the capability. A reader who was not given notice of the policy's scope
// has no current context, whatever they send.
//
// The sequences are the messages' own, never the caller's. An id that is not an
// active user message of this conversation, written by somebody else and already
// numbered, is ignored without saying which. >> and & round towards minus
// infinity, so negative history needs no case of its own.
//
// ORDER BY block gives every writer one lock order: without it two tabs of the
// same reader deadlock. The union is taken against the latest committed row, so
// concurrent writers lose nothing, and a write with no new bit leaves the row
// alone and returns no row.
//
// Minutes are kept in direct conversations only, from one reading of the
// database clock per statement. A minute already stored wins, whatever the clock
// says now: COALESCE and not LEAST, so that repeating a message next to a new
// one cannot change it, not even after the clock was set back.
func recordExposuresQuery(target readTarget) string {
	direct := `false`
	if target.kind == ConversationReadTargetDM {
		direct = `EXISTS (SELECT 1 FROM chat.dm_conversations WHERE id = $3 AND type = 'direct')`
	}
	return `
		WITH authorized AS (` + target.authorized + `
			  AND (SELECT chat.exposure_collection_open())
		), current AS (
			` + receiptConversation(target) + `
			  AND ` + accessContext(target, "$5") + ` = $6::text
			  AND (SELECT chat.reader_was_informed($1::uuid, $2::uuid))
		), seen AS (
			SELECT DISTINCT m.message_seq AS seq
			FROM chat.messages m
			JOIN current a ON a.workspace_id = m.workspace_id AND a.id = m.` + target.column + `
			WHERE m.id = ANY ($4::uuid[]) AND m.message_seq IS NOT NULL
			  AND m.status = 'active' AND m.kind = 'user' AND m.sender_id <> $2
		), blocks AS (
			SELECT seq >> 8 AS block, bit_or(set_bit(repeat('0', 256)::bit(256), (seq & 255)::int, 1)) AS bits
			FROM seen GROUP BY 1
		), stored AS (
			INSERT INTO chat.message_exposure AS e (workspace_id, ` + target.column + `, block, user_id, bits, exposed_min)
			SELECT $1, $3, b.block, $2, b.bits, CASE WHEN ` + direct + ` THEN (
				SELECT array_agg(CASE get_bit(b.bits, i) WHEN 1 THEN ` + exposureMinute(`statement_timestamp()`) + ` END ORDER BY i)
				FROM generate_series(0, 255) i) END
			FROM blocks b
			ORDER BY b.block
			ON CONFLICT (` + target.column + `, block, user_id) WHERE ` + target.column + ` IS NOT NULL DO UPDATE
			SET bits = e.bits | EXCLUDED.bits,
				exposed_min = (
					SELECT array_agg(COALESCE(u.stored, u.incoming) ORDER BY u.i)
					FROM unnest(e.exposed_min, EXCLUDED.exposed_min) WITH ORDINALITY u(stored, incoming, i))
			WHERE (e.bits | EXCLUDED.bits) <> e.bits
			RETURNING 1
		)
		SELECT EXISTS (SELECT 1 FROM authorized), EXISTS (SELECT 1 FROM current), EXISTS (SELECT 1 FROM stored)`
}

// RecordExposures stores that userID was shown messageIDs, and says whether any
// of them was new. It is one autocommitted statement, so by the time it returns
// true the new bits are committed; that is what a read counts invalidation may
// start from.
//
// A conversation the caller may not read, or that does not exist, is ErrNotFound,
// and so is any while nothing is collected here. One they may read is
// ErrExposureContextStale when accessContext is not the current one, the session
// ended, the policy has no receipts there or they were not given notice: which of
// them is not said, because the answer is the same, to drop those exposures and
// take a new context from the sidebar. Limits on the batch belong to the
// endpoint.
func (s *PGXMessageExposureStore) RecordExposures(ctx context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, messageIDs []string) (bool, error) {
	target, ok := readTargets[targetType]
	if !ok {
		return false, domain.ErrInvalidInput
	}
	var allowed, current, recorded bool
	if err := s.pool.QueryRow(ctx, recordExposuresQuery(target), workspaceID, userID, targetID, messageIDs, sessionID, accessContext).Scan(&allowed, &current, &recorded); err != nil {
		return false, fmt.Errorf("record message exposures: %w", err)
	}
	if !allowed {
		return false, domain.ErrNotFound
	}
	if !current {
		return false, domain.ErrExposureContextStale
	}
	return recorded, nil
}
