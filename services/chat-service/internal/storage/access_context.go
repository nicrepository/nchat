package storage

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// The access context (issue #1226, decision T-1) is what tells an exposure that
// happened under the access a reader has now from one that happened under an
// access revoked since. The sidebar hands it out per conversation, the client
// sends it back with each exposure, and the statement that writes recomputes it.
//
// It is a digest of the identity, the session, the conversation and its type,
// and the five marks of chat.access_marks (migration 000087) that a revocation
// replaces. It reveals none of them.

// accessContext is that digest for conversation `conv` of workspace $1 and reader
// $2; session is the placeholder of the session id. Every part has a fixed form
// without the separator, so no two different inputs read the same. || and not
// concat_ws: a workspace without its mark has no context at all, instead of one
// that could be computed without the server.
func accessContext(target readTarget, session string) string {
	mark := func(scope, user string) string {
		return `(SELECT mark::text FROM chat.access_marks WHERE scope_id = ` + scope + ` AND user_id = ` + user + `)`
	}
	const whole = `'00000000-0000-0000-0000-000000000000'`
	return `encode(sha256(convert_to(` + strings.Join([]string{
		`'v1:` + target.kind + `'`, `$1::uuid::text`, `conv.id::text`, `conv.type`, `$2::uuid::text`, session + `::uuid::text`,
		mark(`$1::uuid`, whole),
		`COALESCE(` + mark(`$1::uuid`, `$2::uuid`) + `, '')`,
		`COALESCE(` + mark(`$2::uuid`, whole) + `, '')`,
		`COALESCE(` + mark(`conv.id`, whole) + `, '')`,
		`COALESCE(` + mark(`conv.id`, `$2::uuid`) + `, '')`,
	}, ` || '|' || `) + `, 'UTF8')), 'hex')`
}

// receiptsAllowed is "the policy of workspace `w` has receipts in conversation
// `conv`", spelled out from the shared vocabulary.
func receiptsAllowed(target readTarget) string {
	modes := func(conversation string) string {
		var allowed []string
		for _, mode := range readreceiptpolicy.Modes {
			if mode.Allows(conversation) {
				allowed = append(allowed, `'`+string(mode)+`'`)
			}
		}
		return `w.read_receipts_mode IN (` + strings.Join(allowed, `, `) + `)`
	}
	if target.kind == ConversationReadTargetChannel {
		return modes(readreceiptpolicy.ConversationChannel)
	}
	return `CASE conv.type WHEN 'direct' THEN ` + modes(readreceiptpolicy.ConversationDirect) +
		` WHEN 'group' THEN ` + modes(readreceiptpolicy.ConversationGroup) + ` ELSE false END`
}

// ExposureContexts returns the reader's access context for every conversation
// they may read now and whose type the policy allows receipts in, keyed like
// ReadStates. One statement for the whole sidebar, which writes nothing.
//
// There is none at all while the collection gate is closed or the reader was not
// given notice of the policy's scope (chat/000089). Both are subqueries of their
// own, so they are asked once and not once per conversation.
func (s *PGXMessageExposureStore) ExposureContexts(ctx context.Context, workspaceID, userID, sessionID string) (map[string]string, error) {
	list := func(kind string) string {
		target := readTargets[kind]
		return `SELECT '` + kind + `', conv.id::text, ` + accessContext(target, "$3") + target.visible + ` AND ` + receiptsAllowed(target) +
			` AND (SELECT chat.exposure_collection_open()) AND (SELECT chat.reader_was_informed($1::uuid, $2::uuid))`
	}
	rows, err := s.pool.Query(ctx,
		list(ConversationReadTargetChannel)+` UNION ALL `+list(ConversationReadTargetDM), workspaceID, userID, sessionID)
	if err != nil {
		return nil, fmt.Errorf("list exposure contexts: %w", err)
	}
	defer rows.Close()
	contexts := make(map[string]string)
	for rows.Next() {
		var kind, id string
		var digest *string
		if err := rows.Scan(&kind, &id, &digest); err != nil {
			return nil, fmt.Errorf("scan exposure context: %w", err)
		}
		if digest != nil {
			contexts[kind+"\x00"+id] = *digest
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate exposure contexts: %w", err)
	}
	return contexts, nil
}

// ReceiptPolicies returns the read receipt policy of every workspace, by id.
func (s *PGXMessageExposureStore) ReceiptPolicies(ctx context.Context) (map[string]readreceiptpolicy.Policy, error) {
	rows, err := s.pool.Query(ctx, `SELECT id::text, read_receipts_mode, read_receipts_reader_names FROM chat.workspaces`)
	if err != nil {
		return nil, fmt.Errorf("list receipt policies: %w", err)
	}
	defer rows.Close()
	policies := make(map[string]readreceiptpolicy.Policy)
	for rows.Next() {
		var id string
		var policy readreceiptpolicy.Policy
		if err := rows.Scan(&id, &policy.Mode, &policy.ReaderNames); err != nil {
			return nil, fmt.Errorf("scan receipt policy: %w", err)
		}
		policies[id] = policy
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate receipt policies: %w", err)
	}
	return policies, nil
}

// ExposedConversations lists the workspace's conversations that hold exposures,
// without saying whose. The EXISTS reads one entry of the conversation's index.
func (s *PGXMessageExposureStore) ExposedConversations(ctx context.Context, workspaceID string) ([]domain.ExposedConversation, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT c.workspace_id::text, 'channel', c.id::text, 'channel' FROM chat.channels c
		WHERE c.workspace_id = $1 AND EXISTS (SELECT 1 FROM chat.message_exposure e WHERE e.channel_id = c.id)
		UNION ALL
		SELECT d.workspace_id::text, 'dm', d.id::text, d.type FROM chat.dm_conversations d
		WHERE d.workspace_id = $1 AND EXISTS (SELECT 1 FROM chat.message_exposure e WHERE e.dm_conversation_id = d.id)`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("list exposed conversations: %w", err)
	}
	return scanExposedConversations(rows)
}

func scanExposedConversations(rows pgx.Rows) ([]domain.ExposedConversation, error) {
	defer rows.Close()
	var conversations []domain.ExposedConversation
	for rows.Next() {
		var c domain.ExposedConversation
		if err := rows.Scan(&c.WorkspaceID, &c.TargetType, &c.TargetID, &c.Type); err != nil {
			return nil, fmt.Errorf("scan exposed conversation: %w", err)
		}
		conversations = append(conversations, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate exposed conversations: %w", err)
	}
	return conversations, nil
}
