package storage

import (
	"strings"

	"github.com/nicrepository/nchat/libs/go/platform/authsession"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// receiptConversation selects from CTE `authorized` the conversation in which
// receipts exist for its reader right now: the policy allows them in its type and
// session $5 is live. named says whether readers may be identified there. A direct
// conversation identifies its only reader by nature, so the switch for lists of
// names does not reach it.
//
// It ends in a WHERE, for the caller to narrow.
func receiptConversation(target readTarget) string {
	conversations, named := `chat.channels`, `w.read_receipts_reader_names`
	if target.kind == ConversationReadTargetDM {
		conversations, named = `chat.dm_conversations`, `(conv.type = 'direct' OR w.read_receipts_reader_names)`
	}
	return `SELECT conv.id, conv.workspace_id, ` + named + ` AS named
			FROM authorized a
			JOIN ` + conversations + ` conv ON conv.id = a.id
			JOIN chat.workspaces w ON w.id = a.workspace_id
			WHERE ` + receiptsAllowed(target) + `
			  AND EXISTS (` + strings.Replace(authsession.ActiveSessionCTE, "$1", "$5::uuid", 1) + ` SELECT 1 FROM active_session)`
}

// ReceiptCTEs is the authorization every query of read receipts starts from
// (issue #1226, P6): a WITH clause whose last parts are the only rows such a query
// may count or list. #1224 and #1225 append their SELECT to it, so what they
// answer and what allowed it come from one snapshot. Parameters: $1 workspace and
// $2 author, both from the session; $3 conversation; $4 message ids, whose number
// the endpoint limits; $5 session.
//
//   - authorized: a row if $2 may read $3 now. None is the usual 404.
//   - receipt_conversation: a row if receipts exist there too, with `named`.
//   - receipt_messages (id, seq): those of $4 that are $2's own active user
//     messages of $3. The others are absent, without a word on why.
//   - receipt_exposures (message_id, reader_id, exposed_min): who was shown them,
//     $2 excluded. It comes from the stored bits alone: a reader who left or was
//     suspended is still in it. It is for counting. exposed_min is NULL outside
//     direct conversations.
//   - receipt_readers: receipt_exposures as people, with display_name and
//     avatar_url. Empty unless `named`, and without those who cannot read the
//     conversation now, by the same rule `authorized` applies to $2 (decision
//     T-7), or whose account is not active.
//
// reader_id orders, deduplicates and pages. It never leaves the server.
func ReceiptCTEs(targetType string) (string, error) {
	target, ok := readTargets[targetType]
	if !ok {
		return "", domain.ErrInvalidInput
	}
	return `
		WITH authorized AS (` + target.authorized + `
		), receipt_conversation AS (
			` + receiptConversation(target) + `
		), receipt_messages AS (
			SELECT m.id, m.message_seq AS seq
			FROM chat.messages m
			JOIN receipt_conversation c ON c.workspace_id = m.workspace_id AND c.id = m.` + target.column + `
			WHERE m.id = ANY ($4::uuid[]) AND m.message_seq IS NOT NULL
			  AND m.status = 'active' AND m.kind = 'user' AND m.sender_id = $2
		), receipt_exposures AS (
			SELECT m.id AS message_id, e.user_id AS reader_id, e.exposed_min[(m.seq & 255) + 1] AS exposed_min
			FROM receipt_messages m
			JOIN chat.message_exposure e ON e.` + target.column + ` = $3 AND e.block = m.seq >> 8
			WHERE get_bit(e.bits, (m.seq & 255)::int) = 1 AND e.user_id <> $2
		), receipt_readers AS (
			SELECT x.message_id, x.reader_id, x.exposed_min,
			       ` + authsession.DisplayNameExpr + ` AS display_name, COALESCE(u.avatar_url, '') AS avatar_url
			FROM receipt_exposures x
			JOIN receipt_conversation c ON c.named
			JOIN auth.users u ON u.id = x.reader_id AND u.status = 'active' AND u.deleted_at IS NULL
			WHERE EXISTS (` + strings.ReplaceAll(target.authorized, "$2", "x.reader_id") + `)
		)`, nil
}
