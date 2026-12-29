package domain

import "time"

// ReadThrough is how far a reader has read one conversation (issue #1082).
//
// With a MessageID it is a position in the timeline's canonical
// (created_at, id) order: that message and everything before it are read. With
// none it is an instant — everything created at or before CreatedAt is read —
// which is what a read state written before the cursor existed means.
type ReadThrough struct {
	CreatedAt time.Time
	MessageID *string
}

// MaxUnreadCountCap bounds the unread count returned per conversation (issue
// #1316): 0..99 are exact, and 100 means "99+" in the UI so rewinding a large
// conversation never scans an unbounded history. The mention count shares it.
const MaxUnreadCountCap = 100

// ConversationReadState is the server's answer to "what has this reader not
// read here": the count (capped at MaxUnreadCountCap), the point it is counted
// from, and the manual mark-as-unread epoch.
type ConversationReadState struct {
	UnreadCount int
	// UnreadMentionCount is how many of those messages mention this reader
	// (issue #1393), by the rule that notified them, capped like UnreadCount.
	UnreadMentionCount int
	ReadThrough        *ReadThrough
	UnreadEpoch        int64
	// ReadSeq is the cumulative shadow cursor, with the database time of its
	// last strict advance. Neither is evidence of individual exposure, and a
	// manual mark-as-unread moves neither. Only MarkRead loads them: nil in any
	// other answer means "not read here", not "never read".
	ReadSeq           *int64
	ReadSeqAdvancedAt *time.Time
}
