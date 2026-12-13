package ws

// Issue #1056: meeting changes converge without F5.
//
// meeting.updated is an invalidation hint and nothing more. It names the
// conversation the meeting belongs to and the meeting, and the client re-reads
// the meeting through GET /api/chat/meetings/{id}, which re-authorizes it for
// that reader. No title, time, status, roster or actor travels, so a
// subscriber that may read the conversation but not the meeting (an
// invited_only meeting) learns only an id it already holds through the card,
// and a remote node cannot inject meeting state.
//
// Routing reuses the conversation route every other target-scoped event uses:
// the local queue and the remote bus copy are both re-authorized per subscriber
// at fan-out, and a delivery skipped because access could not be proven becomes
// a #947 gap that conversation.sync_required later closes. A meeting without a
// conversation has no realtime route here; its readers converge by refetching
// on reconnect and when the page becomes visible again.
//
// Payload-free also makes it idempotent and order-insensitive: duplicates and
// reordered copies each mean "re-read now", and the read returns the committed
// state whatever order the hints arrived in.

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// PublishMeetingUpdated broadcasts that a meeting attached to a channel or DM
// changed. Callers invoke it only after the write committed.
//
// Delivery follows message.acknowledgement_updated: local fan-out first, then a
// best-effort bus copy for the other replicas. A failed bus publish costs the
// remote readers a refetch on their next reconnect or visibility change, never
// the committed meeting.
func (h *Hub) PublishMeetingUpdated(ctx context.Context, workspaceID string, targetType TargetType, targetID, meetingID string) {
	if workspaceID == "" || targetID == "" || meetingID == "" || !isConversationTarget(targetType) {
		return
	}
	evt := Event{
		SchemaVersion: CurrentEventSchemaVersion, Type: EventTypeMeetingUpdated,
		WorkspaceID: workspaceID, TargetType: targetType, TargetID: targetID,
		MeetingID:        meetingID,
		EventID:          uuid.New().String(),
		SourceInstanceID: h.presenceInstanceID, CreatedAt: time.Now().UTC(),
	}
	data, err := json.Marshal(evt)
	if err != nil {
		h.logger.ErrorContext(ctx, "ws: marshal meeting.updated", "error", err)
		return
	}
	select {
	case h.bcast <- broadcastReq{event: evt, data: data}:
	case <-ctx.Done():
		return
	case <-h.quit:
		return
	}
	if err := h.bus.Publish(ctx, evt); err != nil {
		// No meeting, workspace or target id in the line: the failure is
		// operational, and which meeting changed is not.
		h.logger.WarnContext(ctx, "ws: meeting.updated bus publish failed",
			"target_type", string(targetType), "error", err)
	}
}

func isConversationTarget(targetType TargetType) bool {
	return targetType == TargetTypeChannel || targetType == TargetTypeDM
}

// canonicalizeMeetingEvent validates a relayed meeting.updated: a conversation
// route and a UUID meeting id, nothing else. Blocks that belong to other event
// types are dropped rather than forwarded.
func canonicalizeMeetingEvent(evt Event) (Event, bool) {
	if !isConversationTarget(evt.TargetType) {
		return Event{}, false
	}
	id, err := uuid.Parse(evt.MeetingID)
	if err != nil {
		return Event{}, false
	}
	evt.MeetingID = id.String()
	evt.Pin, evt.Members, evt.Reaction, evt.Attachment, evt.Call = nil, nil, nil, nil, nil
	return evt, true
}
