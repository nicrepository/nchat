package ws

// Issue #1222: what a committed read or mark-as-unread says in realtime. Two
// events with two audiences, never merged:
//
//   - read_cursor.updated is the reader's own position, for the reader's own
//     sessions only;
//   - read_counts.invalidated tells everyone who may read the conversation that
//     its read counts may be out of date, and nothing else. It is off unless
//     WithReadCountsInvalidation(true): even without an identity, in a direct
//     conversation it says that the other person has just read, which the
//     workspace's policy has to allow first (#1226). It starts from committed new
//     exposures (#1364) and never from the cumulative cursor.

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	// readCountsWindow is how long a conversation's changes are gathered into one
	// read_counts.invalidated.
	readCountsWindow = 2 * time.Second
	// readCountsMaxPending bounds the conversations waiting for one window. Past
	// it a conversation is skipped until its next change: the signal is a hint.
	readCountsMaxPending = 4096
	// readCountsBusTimeout bounds the bus half of one flush as a whole, so an
	// unreachable bus delays the next window once and not once per conversation.
	readCountsBusTimeout = 5 * time.Second
)

// ReadCursorPayload is the reader's stored position after a committed write.
//
// Two positions compare by unread_epoch first and by read_through second, and
// the greater one stands: that absorbs duplicate, late and out-of-order events
// and still lets a mark-as-unread, which raises the epoch, move the point back.
// read_seq is compared on its own and never moves back. No count travels here.
type ReadCursorPayload struct {
	UnreadEpoch int64 `json:"unread_epoch"`
	// ReadThrough is null when nothing is read. Same contract as the HTTP one.
	ReadThrough *ReadThroughPayload `json:"read_through"`
	// ReadSeq is absent when the write did not load it: "not said here", never
	// "none".
	ReadSeq *int64 `json:"read_seq,string,omitempty"`
}

// ReadThroughPayload is a read point. MessageSeq is present only when unread is
// derived in message_seq order (issue #1221), and is then the position;
// otherwise the position is (CreatedAt, MessageID).
type ReadThroughPayload struct {
	CreatedAt  time.Time `json:"created_at"`
	MessageID  *string   `json:"message_id"`
	MessageSeq *int64    `json:"message_seq,string,omitempty"`
}

// PublishReadCursorUpdated gives userID's own sessions, on every instance, the
// position a committed write left stored. Callers pass the state read back after
// the commit, never the position that was requested.
//
// Best-effort like every publish here: a session that misses it converges on its
// next refetch.
func (h *Hub) PublishReadCursorUpdated(
	ctx context.Context, workspaceID string, targetType TargetType, targetID, userID string, cursor ReadCursorPayload,
) {
	h.publishUserScopedConversationEvent(ctx, Event{
		Type: EventTypeReadCursorUpdated, WorkspaceID: workspaceID, TargetType: targetType, TargetID: targetID,
		RecipientUserID: userID, ReadCursor: &cursor,
	})
}

// isUserScopedConversationEvent reports whether an event is about a
// conversation but addressed to one user's sessions rather than to its
// subscribers.
func isUserScopedConversationEvent(eventType EventType) bool {
	switch eventType {
	case EventTypeConversationAvailable, EventTypeConversationRead, EventTypeConversationUnread,
		EventTypeReadCursorUpdated:
		return true
	default:
		return false
	}
}

// hasLocalUserSession lets a remote user-scoped event be dropped before its
// authorization query when nobody here would receive it.
func (h *Hub) hasLocalUserSession(workspaceID, userID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, client := range h.clients {
		if client.workspaceID == workspaceID && client.userID == userID {
			return true
		}
	}
	return false
}

// routeOnly keeps an event's envelope and drops every payload block, including
// any added to Event later.
func routeOnly(evt Event) Event {
	return Event{
		SchemaVersion: evt.SchemaVersion, Type: evt.Type,
		WorkspaceID: evt.WorkspaceID, TargetType: evt.TargetType, TargetID: evt.TargetID,
		RecipientUserID: evt.RecipientUserID,
		EventID:         evt.EventID, SourceInstanceID: evt.SourceInstanceID, CreatedAt: evt.CreatedAt,
	}
}

// canonicalizeReadCursorEvent validates a remote read_cursor.updated. A position
// this version cannot read is dropped whole: half of one is a wrong position.
func canonicalizeReadCursorEvent(evt Event) (Event, bool) {
	cursor := evt.ReadCursor
	if cursor == nil || cursor.UnreadEpoch < 0 || !isConversationTarget(evt.TargetType) {
		return Event{}, false
	}
	clean := ReadCursorPayload{UnreadEpoch: cursor.UnreadEpoch, ReadSeq: cursor.ReadSeq}
	if point := cursor.ReadThrough; point != nil {
		if point.CreatedAt.IsZero() {
			return Event{}, false
		}
		through := *point
		if point.MessageID != nil {
			id, err := uuid.Parse(*point.MessageID)
			if err != nil {
				return Event{}, false
			}
			canonical := id.String()
			through.MessageID = &canonical
		}
		clean.ReadThrough = &through
	}
	evt = routeOnly(evt)
	evt.ReadCursor = &clean
	return evt, true
}

// canonicalizeReadCountsEvent reduces a remote read_counts.invalidated to its
// route. TargetTypeUser is refused: it would address one user instead of the
// conversation's subscribers.
func canonicalizeReadCountsEvent(evt Event) (Event, bool) {
	if !isConversationTarget(evt.TargetType) {
		return Event{}, false
	}
	return routeOnly(evt), true
}

// readCountsSignal gathers the conversations whose read counts may have changed
// since the last flush. A nil *readCountsSignal is the closed gate.
type readCountsSignal struct {
	mu      sync.Mutex
	pending map[targetKey]struct{}
}

// WithReadCountsInvalidation opens read_counts.invalidated, both publishing it
// and delivering the ones other instances publish. Closed by default.
func WithReadCountsInvalidation(enabled bool) HubOption {
	return func(h *Hub) {
		h.readCounts = nil
		if enabled {
			h.readCounts = &readCountsSignal{pending: make(map[targetKey]struct{})}
		}
	}
}

// InvalidateReadCounts notes that a commit, such as one that recorded new
// exposures (issue #1364), may have changed the conversation's read counts. It
// takes no reader on purpose: there is nothing here that could leak one. The
// signal leaves with the next flush.
func (h *Hub) InvalidateReadCounts(workspaceID string, targetType TargetType, targetID string) {
	signal := h.readCounts
	if signal == nil || workspaceID == "" || targetID == "" || !isConversationTarget(targetType) {
		return
	}
	key := targetKey{workspaceID: workspaceID, targetType: targetType, targetID: targetID}
	signal.mu.Lock()
	defer signal.mu.Unlock()
	if len(signal.pending) < readCountsMaxPending {
		signal.pending[key] = struct{}{}
	}
}

// take empties the pending set.
func (s *readCountsSignal) take() map[targetKey]struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	pending := s.pending
	s.pending = make(map[targetKey]struct{})
	return pending
}

// runReadCountsSignal flushes once per window, counted from the end of the
// previous flush, so this instance never signals a conversation twice within
// one. What is pending at shutdown is dropped.
//
// ponytail: the bound is per instance, so R instances can send R signals per
// conversation and window. A cluster-wide one needs a shared lease in Valkey;
// add it if the measured fan-out asks for it.
func (h *Hub) runReadCountsSignal(window time.Duration) {
	defer h.broadcastWG.Done()
	for {
		timer := time.NewTimer(window)
		select {
		case <-h.quit:
			timer.Stop()
			return
		case <-timer.C:
		}
		h.flushReadCounts()
	}
}

// flushReadCounts sends one route-only signal per pending conversation. The
// local queue re-checks every subscriber's access at fan-out, as it does for
// message.acknowledgement_updated, and so does every remote instance's.
func (h *Hub) flushReadCounts() {
	pending := h.readCounts.take()
	events := make([]Event, 0, len(pending))
	for key := range pending {
		evt := Event{
			SchemaVersion: CurrentEventSchemaVersion, Type: EventTypeReadCountsInvalidated,
			WorkspaceID: key.workspaceID, TargetType: key.targetType, TargetID: key.targetID,
			EventID:          uuid.NewString(),
			SourceInstanceID: h.presenceInstanceID, CreatedAt: time.Now().UTC(),
		}
		data, err := json.Marshal(evt)
		if err != nil {
			h.logger.Error("ws: marshal read_counts.invalidated", "error", err)
			continue
		}
		select {
		case h.bcast <- broadcastReq{event: evt, data: data}:
		case <-h.quit:
			return
		}
		events = append(events, evt)
	}
	h.relayReadCounts(events)
}

// relayReadCounts puts the flushed signals on the bus, stopping at the first
// failure: a lost signal costs a stale count until the next one or a refetch.
func (h *Hub) relayReadCounts(events []Event) {
	ctx, cancel := context.WithTimeout(context.Background(), readCountsBusTimeout)
	defer cancel()
	for sent, evt := range events {
		if h.isShuttingDown() {
			return
		}
		if err := h.bus.Publish(ctx, evt); err != nil {
			h.logger.Warn("ws: read_counts.invalidated bus publish failed",
				"unsent", len(events)-sent, "error", err)
			return
		}
	}
}
