package storage

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

const (
	ConversationReadTargetChannel = "channel"
	ConversationReadTargetDM      = "dm"
)

// A read state row holds two independent claims (issue #1082, migration 000069):
//
//   - the legacy boundary, last_read_at: everything created at or before it is
//     read. last_read_message_id beside it is informational and never compared;
//   - the message cursor, (cursor_created_at, cursor_message_id): that message
//     and everything before it in the canonical (created_at, id) order are read.
//
// A message is read when either claim covers it. Both are prefixes of the same
// total order, so their union is the later of the two. A read never moves
// either back, so it never moves the union back; only a manual mark-as-unread
// rewinds both, under a new unread_epoch (issue #1316). A writer that predates
// the cursor only knows the boundary, so it can neither corrupt nor reinterpret
// the cursor.
//
// A third claim, read_seq (issue #1217, migration 000080), is a prefix of the
// message_seq order instead, which can disagree with (created_at, id). It never
// moves back, a mark-as-unread included, so it says how far the reader ever got
// and can never say what is unread.
//
// unread_seq (issue #1221, migration 000084) is that: the unread frontier in
// message_seq order. Every write maintains it, and it moves back with a
// mark-as-unread. Unread and read_through are derived from it only by a store
// built WithSequenceUnread(true); otherwise they stay on the two legacy claims.
type ConversationReadStateStore interface {
	MarkRead(ctx context.Context, workspaceID, userID, targetType, targetID string, lastReadMessageID *string, expectedUnreadEpoch *int64, sequenceOrder bool) (domain.ConversationReadState, error)
	MarkUnread(ctx context.Context, workspaceID, userID, targetType, targetID, messageID string) (domain.ConversationReadState, error)
	ReadStates(ctx context.Context, workspaceID, userID string) (map[string]domain.ConversationReadState, error)
}

type PGXConversationReadStateStore struct {
	pool Pool
	// sequenceUnread derives unread from unread_seq instead of the legacy claims.
	sequenceUnread bool
}

func NewPGXConversationReadStateStore(pool Pool) *PGXConversationReadStateStore {
	return &PGXConversationReadStateStore{pool: pool}
}

// WithSequenceUnread opens or closes the unread predicate by message_seq (issue
// #1221). Closed, the default, no read of this store names unread_seq.
func (s *PGXConversationReadStateStore) WithSequenceUnread(enabled bool) *PGXConversationReadStateStore {
	s.sequenceUnread = enabled
	return s
}

// readTarget is what differs between a channel and a DM read cursor: who may
// read the conversation, and which column names it. The cursor rule itself is
// one statement for both (issue #1082).
type readTarget struct {
	kind       string
	authorized string
	column     string
	// visible lists the conversations of this kind the caller may read, as
	// alias `conv`, joined to the caller's read state as alias `rs`.
	visible string
}

var readTargets = map[string]readTarget{
	ConversationReadTargetChannel: {
		kind: ConversationReadTargetChannel,
		authorized: `
			SELECT c.id, c.workspace_id
			FROM chat.channels c
			JOIN chat.workspaces w ON w.id = c.workspace_id AND w.status = 'active'
			JOIN chat.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
			WHERE c.id = $3 AND c.workspace_id = $1 AND c.status = 'active'
			  AND chat.channel_visible_to_user(c.id, $2::uuid)`,
		column: "channel_id",
		visible: `
			FROM chat.channels conv
			JOIN chat.workspaces w ON w.id = conv.workspace_id AND w.status = 'active'
			JOIN chat.workspace_members wm ON wm.workspace_id = conv.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
			LEFT JOIN chat.conversation_read_state rs ON rs.user_id = $2 AND rs.workspace_id = $1 AND rs.channel_id = conv.id
			WHERE conv.workspace_id = $1 AND conv.status = 'active' AND chat.channel_visible_to_user(conv.id, $2::uuid)`,
	},
	ConversationReadTargetDM: {
		kind: ConversationReadTargetDM,
		authorized: `
			SELECT dc.id, dc.workspace_id
			FROM chat.dm_conversations dc
			JOIN chat.workspaces w ON w.id = dc.workspace_id AND w.status = 'active'
			JOIN chat.workspace_members wm ON wm.workspace_id = dc.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
			JOIN chat.dm_members dm ON dm.conversation_id = dc.id AND dm.user_id = $2 AND dm.status = 'active'
			WHERE dc.id = $3 AND dc.workspace_id = $1 AND dc.status = 'active'`,
		column: "dm_conversation_id",
		visible: `
			FROM chat.dm_conversations conv
			JOIN chat.workspaces w ON w.id = conv.workspace_id AND w.status = 'active'
			JOIN chat.workspace_members wm ON wm.workspace_id = conv.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
			JOIN chat.dm_members dm ON dm.conversation_id = conv.id AND dm.user_id = $2 AND dm.status = 'active'
			LEFT JOIN chat.conversation_read_state rs ON rs.user_id = $2 AND rs.workspace_id = $1 AND rs.dm_conversation_id = conv.id
			WHERE conv.workspace_id = $1 AND conv.status = 'active'`,
	},
}

// The forward-only guards of markReadQuery's upsert, evaluated under
// ON CONFLICT against the latest committed row. Each claim moves only past
// itself, so a request may advance one, both or neither. unreadEpochMatches
// prevents an in-flight read from undoing a newer manual mark-as-unread (#1316).
const (
	legacyCursorAdvances = `(rs.cursor_created_at IS NULL
		OR (rs.cursor_created_at, rs.cursor_message_id) < (EXCLUDED.cursor_created_at, EXCLUDED.cursor_message_id))`
	readSeqAdvances    = `(EXCLUDED.read_seq IS NOT NULL AND (rs.read_seq IS NULL OR EXCLUDED.read_seq > rs.read_seq))`
	unreadEpochMatches = `($5::bigint IS NULL OR rs.unread_epoch = $5::bigint)`
	// The last term refuses a frontier checked against a snapshot older than a
	// rewind: what lies between the two frontiers was not looked at.
	unreadSeqAdvances = `(EXCLUDED.unread_seq IS NOT NULL AND (rs.unread_seq IS NULL OR EXCLUDED.unread_seq > rs.unread_seq)
		AND ($6::boolean OR COALESCE(rs.unread_seq >= (SELECT unread_seq FROM prior), (SELECT unread_seq FROM prior) IS NULL)))`
)

// lowestSeq is below every message_seq: the frontier of a reader without one.
const lowestSeq = `'-9223372036854775808'::bigint`

// markReadQuery advances the caller's read claims in one statement.
//
// The cursor is a position in the timeline's canonical (created_at, id) order —
// the order every message listing uses — taken from the message itself, never
// from the request's clock or the client. $4 names the message read through;
// NULL means "the whole conversation", resolved here as its newest message the
// caller can see, so a mark-all consumes exactly the snapshot that existed.
//
// The message must belong to the authorized conversation and be visible to the
// caller, or nothing is written. Authorization is decided by this statement's
// snapshot. The cursor only moves forward, compared against the latest
// committed row under ON CONFLICT, so concurrent, duplicate and out-of-order
// requests all leave the greatest position.
//
// The legacy boundary is raised to one microsecond below the cursor's instant
// — the newest instant every message of which the cursor already covers — and
// never lowered. That keeps a release reading only the boundary to a subset of
// what was read, and leaves the union of the two claims unchanged. The
// informational message id is left alone.
//
// read_seq is a third, shadow claim in message_seq order (issue #1217, ADR-0006):
// the named message's own message_seq, or for a mark-all
// the greatest message_seq among the messages the caller can see in this same
// snapshot. A message with no message_seq yet (sequencing not activated, or
// history not backfilled) leaves it where it was. The max() names the
// conversation by the same $1 and $3 the authorized CTE checks, not through a
// join with it, so the planner reads it off the end of the partial sequence
// index (000079); the claim is only ever read FROM target, which exists only
// for an authorized conversation. The claim is MATERIALIZED: inlined, its
// max() would run once per use of read_seq in the INSERT.
// read_seq_advanced_at is the database instant of its last strict advance,
// taken by clock_timestamp() once the row is locked, never moved back. It is
// not proof that any message was seen.
//
// unread_seq is the unread frontier (issue #1221). $6 says the reader's timeline
// is in message_seq order, so everything numbered up to the message read was
// above it and the frontier is that same number. Otherwise the timeline is in
// (created_at, id) order, where a message with a lower sequence can still be
// below the reader: the frontier stops just before the first of those. The scan
// covers only the sequences between the previous frontier and the message read.
func markReadQuery(target readTarget) string {
	conversation := `JOIN authorized a ON a.workspace_id = m.workspace_id AND a.id = m.` + target.column
	visible := messageVisibilityPredicate("m", "$2")
	return `
		WITH authorized AS (` + target.authorized + `
		), target AS (
			SELECT m.id, m.created_at, m.message_seq
			FROM chat.messages m ` + conversation + `
			WHERE ($4::uuid IS NULL OR m.id = $4::uuid)
			  AND ` + visible + `
			ORDER BY m.created_at DESC, m.id DESC
			LIMIT 1
		), claim AS MATERIALIZED (
			SELECT CASE WHEN $4::uuid IS NULL THEN (
				SELECT max(m.message_seq) FROM chat.messages m
				WHERE m.workspace_id = $1 AND m.` + target.column + ` = $3
				  AND m.message_seq IS NOT NULL AND ` + visible + `
			) ELSE t.message_seq END AS read_seq
			FROM target t
		), prior AS (
			SELECT unread_seq FROM chat.conversation_read_state WHERE user_id = $2 AND ` + target.column + ` = $3
		), frontier AS MATERIALIZED (
			SELECT CASE WHEN $6::boolean THEN s.read_seq ELSE COALESCE((
				SELECT m.message_seq - 1 FROM chat.messages m
				WHERE m.workspace_id = $1 AND m.` + target.column + ` = $3
				  AND m.message_seq > COALESCE((SELECT unread_seq FROM prior), ` + lowestSeq + `)
				  AND m.message_seq < s.read_seq AND (m.created_at, m.id) > (t.created_at, t.id)
				  AND m.status = 'active' AND m.sender_id <> $2
				ORDER BY m.message_seq LIMIT 1
			), s.read_seq) END AS unread_seq
			FROM claim s CROSS JOIN target t
		), advanced AS (
			INSERT INTO chat.conversation_read_state AS rs
				(user_id, workspace_id, ` + target.column + `, last_read_at, cursor_created_at, cursor_message_id,
				 read_seq, read_seq_advanced_at, unread_seq)
			SELECT $2, a.workspace_id, a.id, t.created_at - interval '1 microsecond', t.created_at, t.id,
				s.read_seq, CASE WHEN s.read_seq IS NOT NULL THEN clock_timestamp() END, f.unread_seq
			FROM authorized a CROSS JOIN target t CROSS JOIN claim s CROSS JOIN frontier f
			ON CONFLICT (user_id, ` + target.column + `) WHERE ` + target.column + ` IS NOT NULL DO UPDATE
			SET cursor_created_at = CASE WHEN ` + legacyCursorAdvances + ` THEN EXCLUDED.cursor_created_at ELSE rs.cursor_created_at END,
				cursor_message_id = CASE WHEN ` + legacyCursorAdvances + ` THEN EXCLUDED.cursor_message_id ELSE rs.cursor_message_id END,
				last_read_at = CASE WHEN ` + legacyCursorAdvances + ` THEN GREATEST(rs.last_read_at, EXCLUDED.last_read_at) ELSE rs.last_read_at END,
				read_seq = GREATEST(rs.read_seq, EXCLUDED.read_seq),
				read_seq_advanced_at = CASE WHEN ` + readSeqAdvances + `
					THEN GREATEST(rs.read_seq_advanced_at, clock_timestamp()) ELSE rs.read_seq_advanced_at END,
				unread_seq = CASE WHEN ` + unreadSeqAdvances + ` THEN EXCLUDED.unread_seq ELSE rs.unread_seq END,
				updated_at = now()
			WHERE (` + unreadEpochMatches + `) AND (` + legacyCursorAdvances + ` OR ` + readSeqAdvances + ` OR ` + unreadSeqAdvances + `)
			RETURNING 1
		)
		SELECT EXISTS (SELECT 1 FROM authorized), EXISTS (SELECT 1 FROM target), EXISTS (SELECT 1 FROM advanced)`
}

// markUnreadQuery rewinds the caller's read cursor to the position immediately
// preceding message $4 (or NULL when $4 is the first visible message), lowers
// last_read_at to one microsecond below that position (or $4 when first), and
// increments unread_epoch in one atomic statement (issue #1316).
//
// read_seq and read_seq_advanced_at are intentionally left untouched to
// preserve migration 000080's pair check and ADR-0006's shadow invariants.
//
// unread_seq moves to just below what became unread (issue #1221): message $4
// itself when unread is by message_seq ($5), or the lowest sequence among the
// messages from $4 on in (created_at, id) order. A message without a sequence
// leaves no frontier, which reads as nothing read.
// ponytail: that lowest sequence scans the whole reopened range; it goes away
// with the legacy order, and a mark-as-unread is a single manual action.
func markUnreadQuery(target readTarget) string {
	visible := messageVisibilityPredicate("m", "$2")
	return `
		WITH authorized AS (` + target.authorized + `
		), target AS (
			SELECT m.id, m.created_at, m.message_seq
			FROM chat.messages m
			JOIN authorized a ON a.workspace_id = m.workspace_id AND a.id = m.` + target.column + `
			WHERE m.id = $4::uuid
			  AND ` + visible + `
			LIMIT 1
		), previous AS (
			SELECT m.id, m.created_at
			FROM chat.messages m
			JOIN target t ON true
			WHERE m.workspace_id = $1 AND m.` + target.column + ` = $3
			  AND (m.created_at, m.id) < (t.created_at, t.id)
			  AND ` + visible + `
			ORDER BY m.created_at DESC, m.id DESC
			LIMIT 1
		), frontier AS (
			SELECT CASE WHEN $5::boolean THEN t.message_seq - 1 ELSE (
				SELECT CASE WHEN NOT bool_or(m.message_seq IS NULL) THEN min(m.message_seq + 0) - 1 END
				FROM chat.messages m
				WHERE m.workspace_id = $1 AND m.` + target.column + ` = $3
				  AND (m.created_at, m.id) >= (t.created_at, t.id)
				  AND (m.id = t.id OR (m.status = 'active' AND m.sender_id <> $2))
			) END AS unread_seq
			FROM target t
		), rewound AS (
			INSERT INTO chat.conversation_read_state AS rs
				(user_id, workspace_id, ` + target.column + `, last_read_message_id, last_read_at,
				 cursor_created_at, cursor_message_id, unread_epoch, updated_at, unread_seq)
			SELECT $2, a.workspace_id, a.id, p.id,
				COALESCE(p.created_at, t.created_at) - interval '1 microsecond',
				p.created_at, p.id, 1, now(), f.unread_seq
			FROM authorized a
			CROSS JOIN target t
			CROSS JOIN frontier f
			LEFT JOIN previous p ON true
			ON CONFLICT (user_id, ` + target.column + `) WHERE ` + target.column + ` IS NOT NULL DO UPDATE
			SET last_read_message_id = EXCLUDED.last_read_message_id,
				last_read_at = EXCLUDED.last_read_at,
				cursor_created_at = EXCLUDED.cursor_created_at,
				cursor_message_id = EXCLUDED.cursor_message_id,
				unread_epoch = rs.unread_epoch + 1,
				unread_seq = EXCLUDED.unread_seq,
				updated_at = now()
		)
		SELECT EXISTS (SELECT 1 FROM authorized), EXISTS (SELECT 1 FROM target)`
}

// unreadPredicate is "message m is read by neither claim of read state rs". A
// missing row reads nothing.
const unreadPredicate = `m.created_at > COALESCE(rs.last_read_at, '-infinity'::timestamptz)
		AND (rs.cursor_created_at IS NULL OR (m.created_at, m.id) > (rs.cursor_created_at, rs.cursor_message_id))`

// sequenceUnreadPredicate is unreadPredicate by message_seq (issue #1221): m is
// above the frontier. The unread count, the first unread message and the mention
// count of one store all use the same one of the two.
const sequenceUnreadPredicate = `m.message_seq > COALESCE(rs.unread_seq, ` + lowestSeq + `)`

// mentionCounts opens a statement with the caller's unread mentions counted per
// conversation, as one <kind>_mentions CTE per target (issue #1393): one pass
// over their own mentions, never one query per conversation.
//
// A mention is a 'mention' row of the notification outbox, so the rule that
// counts is the rule that notified, @all and webhooks included. It counts only
// what the caller may still read because readStateSelect looks it up for the
// conversations visible to them.
//
// Each kind joins the read state on its own column: the unique indexes are per
// column, and a join on COALESCE of the two read the whole table per mention.
//
// A mention is unread by this store's own predicate (issue #1221), so it is
// always one of the messages unread_count counted; message_seq is named only
// when that is the predicate.
func (s *PGXConversationReadStateStore) mentionCounts(scope string, targets ...readTarget) string {
	position, unread := `m.id, m.created_at`, unreadPredicate
	if s.sequenceUnread {
		position, unread = `m.message_seq`, sequenceUnreadPredicate
	}
	query := `
		WITH mentions AS MATERIALIZED (
			SELECT ` + position + `, m.channel_id, m.dm_conversation_id
			FROM chat.notification_outbox n
			JOIN chat.messages m ON m.id = n.message_id AND m.workspace_id = n.workspace_id
			WHERE n.recipient_user_id = $2 AND n.workspace_id = $1 AND n.kind = 'mention'
			  AND m.status = 'active' AND m.sender_id <> $2` + scope + `
		)`
	for _, target := range targets {
		query += fmt.Sprintf(`, %s_mentions AS MATERIALIZED (
			SELECT m.%s AS conversation_id, COUNT(*) AS total
			FROM mentions m
			LEFT JOIN chat.conversation_read_state rs ON rs.user_id = $2 AND rs.workspace_id = $1 AND rs.%s = m.%s
			WHERE m.%s IS NOT NULL AND %s
			GROUP BY 1
		)`, target.kind, target.column, target.column, target.column, target.column, unread)
	}
	return query
}

// mentionTotal is one conversation's count out of mentionCounts, capped.
func mentionTotal(target readTarget) string {
	return fmt.Sprintf(`COALESCE((SELECT LEAST(mc.total, %d) FROM %s_mentions mc WHERE mc.conversation_id = conv.id), 0)`,
		domain.MaxUnreadCountCap, target.kind)
}

// readStateSelect lists the caller's read state for conversations of one kind
// they may read: both claims, the unread epoch, and the unread count capped at
// domain.MaxUnreadCountCap (100, rendered as "99+" by the client). It reads
// mentionCounts, which the statement must open with. Only the
// answer to a read asks for the shadow columns (includeSeq); the sidebar and a
// mark-as-unread keep working with migration 000080 rolled back.
func readStateSelect(target readTarget, includeSeq bool) string {
	sequenceColumns := `NULL::bigint, NULL::timestamptz`
	if includeSeq {
		sequenceColumns = `rs.read_seq, rs.read_seq_advanced_at`
	}
	return fmt.Sprintf(`
		SELECT '%s', conv.id::text, rs.last_read_at, rs.cursor_created_at, rs.cursor_message_id::text,
			COALESCE(rs.unread_epoch, 0),
			(SELECT COUNT(*) FROM (
				SELECT 1 FROM chat.messages m
				WHERE m.workspace_id = conv.workspace_id AND m.%s = conv.id AND m.status = 'active'
				  AND m.sender_id <> $2 AND %s
				LIMIT %d
			) unread_bounded),
			%s, %s%s`,
		target.kind, target.column, unreadPredicate, domain.MaxUnreadCountCap, mentionTotal(target), sequenceColumns, target.visible)
}

// sequenceReadStateSelect is readStateSelect with unread by message_seq (issue
// #1221): what is above the frontier, by the same eligibility and cap. It adds
// the frontier and the first unread message's sequence, which the cap does not
// bound. A message without a sequence would not be counted, so the capability is
// opened only once there is none (scripts/db/verify-unread-seq.sql); after the
// activation of sequencing no new one can appear.
func sequenceReadStateSelect(target readTarget) string {
	unread := fmt.Sprintf(`FROM chat.messages m
				WHERE m.workspace_id = conv.workspace_id AND m.%s = conv.id AND m.status = 'active'
				  AND m.sender_id <> $2 AND %s
				ORDER BY m.message_seq`, target.column, sequenceUnreadPredicate)
	return fmt.Sprintf(`
		SELECT '%s', conv.id::text, rs.last_read_at, rs.cursor_created_at, rs.cursor_message_id::text,
			COALESCE(rs.unread_epoch, 0),
			(SELECT COUNT(*) FROM (SELECT 1 %s LIMIT %d) unread_bounded),
			%s, rs.read_seq, rs.read_seq_advanced_at, rs.unread_seq,
			(SELECT m.message_seq %s LIMIT 1)%s`,
		target.kind, unread, domain.MaxUnreadCountCap, mentionTotal(target), unread, target.visible)
}

// stateSelect is the read state projection of one kind under this store's
// unread predicate.
func (s *PGXConversationReadStateStore) stateSelect(target readTarget, includeSeq bool) string {
	if s.sequenceUnread {
		return sequenceReadStateSelect(target)
	}
	return readStateSelect(target, includeSeq)
}

func (s *PGXConversationReadStateStore) readSingleConversationState(ctx context.Context, target readTarget, workspaceID, userID, targetID string, includeSeq bool) (domain.ConversationReadState, error) {
	// A second statement, deliberately: the upsert's own effect is not visible
	// to the rest of the statement that made it. Whatever another writer did in
	// between is newer still, and equally the truth.
	rows, err := s.pool.Query(ctx,
		s.mentionCounts(` AND m.`+target.column+` = $3`, target)+s.stateSelect(target, includeSeq)+` AND conv.id = $3`,
		workspaceID, userID, targetID)
	if err != nil {
		return domain.ConversationReadState{}, fmt.Errorf("read conversation read state: %w", err)
	}
	states, err := collectReadStates(rows, s.sequenceUnread)
	if err != nil {
		return domain.ConversationReadState{}, err
	}
	// Access lost between the two statements (issue #1217, H3): the caller may
	// not read the conversation now, so it is not found. The write above was
	// authorized by its own snapshot and stays; ErrNotFound does not undo it.
	// The key is the id as PostgreSQL prints it: lower-case hex. The handler
	// admits only the hyphenated form, so lower-casing is the whole difference.
	state, ok := states[target.kind+"\x00"+strings.ToLower(targetID)]
	if !ok {
		return domain.ConversationReadState{}, domain.ErrNotFound
	}
	return state, nil
}

// MarkRead moves the message cursor to lastReadMessageID, or to the newest
// visible message when it is nil, and returns the conversation's read state
// as it stands afterwards. When expectedUnreadEpoch is non-nil, the update is
// skipped if a newer manual mark-as-unread incremented the row's epoch (#1316).
// sequenceOrder is the reader's claim that its timeline is in message_seq order;
// it counts only while unread is derived in that order too (#1221). The answer's
// Moved says whether the write changed the row, which the upsert itself reports.
func (s *PGXConversationReadStateStore) MarkRead(ctx context.Context, workspaceID, userID, targetType, targetID string, lastReadMessageID *string, expectedUnreadEpoch *int64, sequenceOrder bool) (domain.ConversationReadState, error) {
	target, ok := readTargets[targetType]
	if !ok {
		return domain.ConversationReadState{}, domain.ErrInvalidInput
	}
	var allowed, resolved, moved bool
	if err := s.pool.QueryRow(ctx, markReadQuery(target), workspaceID, userID, targetID, lastReadMessageID, expectedUnreadEpoch, s.sequenceUnread && sequenceOrder).Scan(&allowed, &resolved, &moved); err != nil {
		return domain.ConversationReadState{}, fmt.Errorf("mark conversation read: %w", err)
	}
	// An empty conversation has nothing to read through; a named message that
	// did not resolve is not one this caller can claim to have read.
	if !allowed || (lastReadMessageID != nil && !resolved) {
		return domain.ConversationReadState{}, domain.ErrNotFound
	}
	state, err := s.readSingleConversationState(ctx, target, workspaceID, userID, targetID, true)
	state.Moved = err == nil && moved
	return state, err
}

// MarkUnread rewinds the caller's read cursor to the position immediately
// preceding messageID and returns the resulting read state (issue #1316).
func (s *PGXConversationReadStateStore) MarkUnread(ctx context.Context, workspaceID, userID, targetType, targetID, messageID string) (domain.ConversationReadState, error) {
	target, ok := readTargets[targetType]
	if !ok || messageID == "" {
		return domain.ConversationReadState{}, domain.ErrInvalidInput
	}
	var allowed, resolved bool
	if err := s.pool.QueryRow(ctx, markUnreadQuery(target), workspaceID, userID, targetID, messageID, s.sequenceUnread).Scan(&allowed, &resolved); err != nil {
		return domain.ConversationReadState{}, fmt.Errorf("mark conversation unread: %w", err)
	}
	if !allowed || !resolved {
		return domain.ConversationReadState{}, domain.ErrNotFound
	}
	return s.readSingleConversationState(ctx, target, workspaceID, userID, targetID, false)
}

// ReadStates returns the caller's read state for every conversation they may
// read, keyed by target type and id joined by a NUL.
func (s *PGXConversationReadStateStore) ReadStates(ctx context.Context, workspaceID, userID string) (map[string]domain.ConversationReadState, error) {
	channel, dm := readTargets[ConversationReadTargetChannel], readTargets[ConversationReadTargetDM]
	rows, err := s.pool.Query(ctx,
		s.mentionCounts("", channel, dm)+s.stateSelect(channel, false)+`
		UNION ALL`+s.stateSelect(dm, false),
		workspaceID, userID)
	if err != nil {
		return nil, fmt.Errorf("list conversation read states: %w", err)
	}
	return collectReadStates(rows, s.sequenceUnread)
}

// collectReadStates scans readStateSelect, or sequenceReadStateSelect when
// bySequence.
func collectReadStates(rows pgx.Rows, bySequence bool) (map[string]domain.ConversationReadState, error) {
	defer rows.Close()
	states := make(map[string]domain.ConversationReadState)
	for rows.Next() {
		var targetType, targetID string
		var boundary, cursorAt *time.Time
		var cursorID *string
		var unreadEpoch, count, mentions int64
		var readSeq *int64
		var readSeqAdvancedAt *time.Time
		var frontier, firstUnread *int64
		columns := []any{&targetType, &targetID, &boundary, &cursorAt, &cursorID, &unreadEpoch, &count, &mentions, &readSeq, &readSeqAdvancedAt}
		if bySequence {
			columns = append(columns, &frontier, &firstUnread)
		}
		if err := rows.Scan(columns...); err != nil {
			return nil, fmt.Errorf("scan conversation read state: %w", err)
		}
		readThrough := effectiveReadThrough(boundary, cursorAt, cursorID)
		if bySequence {
			readThrough = readThroughFrontier(readThrough, frontier)
		}
		states[targetType+"\x00"+targetID] = domain.ConversationReadState{
			UnreadCount:        int(count),
			UnreadMentionCount: int(mentions),
			ReadThrough:        readThrough,
			UnreadEpoch:        unreadEpoch,
			ReadSeq:            readSeq,
			ReadSeqAdvancedAt:  readSeqAdvancedAt,
			FirstUnreadSeq:     firstUnread,
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate conversation read states: %w", err)
	}
	return states, nil
}

// effectiveReadThrough is the single point both claims add up to: the cursor
// when it reaches past the boundary's instant, else the boundary as an instant
// (no message id — the informational one is never exposed as a position).
func effectiveReadThrough(boundary, cursorAt *time.Time, cursorID *string) *domain.ReadThrough {
	if cursorAt != nil && cursorID != nil && (boundary == nil || cursorAt.After(*boundary)) {
		return &domain.ReadThrough{CreatedAt: *cursorAt, MessageID: cursorID}
	}
	if boundary == nil {
		return nil
	}
	return &domain.ReadThrough{CreatedAt: *boundary}
}

// readThroughFrontier is the read point by message_seq: the frontier, with the
// legacy position kept beside it for a client that knows no other. A reader
// without a frontier has read nothing, whatever the legacy claims say.
func readThroughFrontier(legacy *domain.ReadThrough, frontier *int64) *domain.ReadThrough {
	if legacy == nil || frontier == nil {
		return nil
	}
	legacy.Seq = frontier
	return legacy
}
