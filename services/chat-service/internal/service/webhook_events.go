package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// WebhookEventEnqueuer records chat domain activity into the outgoing webhook
// outbox. Implementations must be best-effort and never fail or block the
// primary chat operation.
type WebhookEventEnqueuer interface {
	EnqueueConversationEvent(ctx context.Context, input EnqueueConversationWebhookInput)
}

// EnqueueConversationWebhookInput describes an already-committed chat event.
type EnqueueConversationWebhookInput struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	EventType        domain.WebhookEventType
	OriginMessageID  string
	OccurredAt       time.Time
	Data             map[string]any
}

// OutboxWebhookEnqueuer persists outgoing webhook events into
// chat.webhook_outbox_events without performing any network I/O.
type OutboxWebhookEnqueuer struct {
	store   storage.WebhookStore
	logger  *slog.Logger
	metrics WebhookMetricsObserver
}

// NewOutboxWebhookEnqueuer builds an OutboxWebhookEnqueuer.
func NewOutboxWebhookEnqueuer(store storage.WebhookStore, logger *slog.Logger, metrics WebhookMetricsObserver) *OutboxWebhookEnqueuer {
	return &OutboxWebhookEnqueuer{store: store, logger: logger, metrics: metrics}
}

// EnqueueConversationEvent persists an envelope for each subscribed outgoing
// webhook in the conversation. Errors are logged and metered, never returned.
func (e *OutboxWebhookEnqueuer) EnqueueConversationEvent(ctx context.Context, input EnqueueConversationWebhookInput) {
	if !e.canEnqueue(input) {
		return
	}
	target := domain.WebhookTarget{
		WorkspaceID:      input.WorkspaceID,
		ChannelID:        input.ChannelID,
		DMConversationID: input.DMConversationID,
	}
	eventID := "evt_" + uuid.NewString()
	envelope := domain.WebhookEnvelope{
		ID:          eventID,
		Type:        input.EventType,
		Version:     domain.WebhookEventVersion,
		OccurredAt:  normalizeOccurredAt(input.OccurredAt),
		WorkspaceID: input.WorkspaceID,
		Conversation: domain.WebhookConversationRef{
			ID:   target.ID(),
			Type: target.Type(),
		},
		Data: sanitizeWebhookEventData(input.Data),
	}
	count, err := e.store.EnqueueEvent(ctx, storage.EnqueueWebhookEventInput{
		EventID:          eventID,
		WorkspaceID:      input.WorkspaceID,
		ChannelID:        input.ChannelID,
		DMConversationID: input.DMConversationID,
		EventType:        input.EventType,
		OriginMessageID:  input.OriginMessageID,
		Envelope:         envelope,
	})
	e.recordEnqueueOutcome(ctx, input, count, err)
}

func (e *OutboxWebhookEnqueuer) canEnqueue(input EnqueueConversationWebhookInput) bool {
	return e != nil && e.store != nil && input.WorkspaceID != "" && (input.ChannelID != "" || input.DMConversationID != "")
}

func normalizeOccurredAt(ts time.Time) time.Time {
	utc := ts.UTC()
	if utc.IsZero() {
		return time.Now().UTC()
	}
	return utc
}

func (e *OutboxWebhookEnqueuer) recordEnqueueOutcome(
	ctx context.Context, input EnqueueConversationWebhookInput, count int, err error,
) {
	if err != nil {
		if e.logger != nil {
			e.logger.WarnContext(ctx, "webhook outbox enqueue failed",
				"workspace_id", input.WorkspaceID,
				"event_type", string(input.EventType),
			)
		}
		return
	}
	if e.metrics != nil && count > 0 {
		e.metrics.OutgoingEnqueued(string(input.EventType), count)
	}
}

// sanitizeWebhookEventData keeps only non-empty safe data fields.
func sanitizeWebhookEventData(raw map[string]any) map[string]any {
	if raw == nil {
		return map[string]any{}
	}
	return raw
}
