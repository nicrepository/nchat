package service

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const (
	defaultWebhookPollInterval   = 2 * time.Second
	defaultWebhookBatchSize      = 20
	defaultWebhookMaxConcurrency = 8
)

// WebhookWorker claims due outgoing deliveries from the outbox and sends them
// concurrently up to a bounded concurrency limit.
type WebhookWorker struct {
	store          storage.WebhookStore
	secretBox      *WebhookSecretBox
	deliverer      WebhookDeliverer
	metrics        WebhookMetricsObserver
	logger         *slog.Logger
	pollInterval   time.Duration
	batchSize      int
	maxConcurrency int
	now            func() time.Time
	jitter         func() float64
}

// NewWebhookWorker builds a WebhookWorker.
func NewWebhookWorker(
	store storage.WebhookStore,
	secretBox *WebhookSecretBox,
	deliverer WebhookDeliverer,
	metrics WebhookMetricsObserver,
	logger *slog.Logger,
) *WebhookWorker {
	if deliverer == nil {
		deliverer = NewWebhookHTTPClient()
	}
	return &WebhookWorker{
		store:          store,
		secretBox:      secretBox,
		deliverer:      deliverer,
		metrics:        metrics,
		logger:         logger,
		pollInterval:   defaultWebhookPollInterval,
		batchSize:      defaultWebhookBatchSize,
		maxConcurrency: defaultWebhookMaxConcurrency,
		now:            func() time.Time { return time.Now().UTC() },
		jitter:         cryptoJitter,
	}
}

func cryptoJitter() float64 {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return 0.5
	}
	return float64(binary.LittleEndian.Uint64(buf[:])>>11) / (1 << 53)
}

// Run polls and dispatches outbox events until ctx is cancelled.
func (w *WebhookWorker) Run(ctx context.Context) {
	ticker := time.NewTicker(w.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.ProcessOnce(ctx)
		}
	}
}

// ProcessOnce claims one batch of due events and processes them concurrently.
func (w *WebhookWorker) ProcessOnce(ctx context.Context) {
	w.observeBacklog(ctx)
	tasks, err := w.store.ClaimDueOutboxEvents(ctx, w.batchSize)
	if err != nil {
		if ctx.Err() == nil && w.logger != nil {
			w.logger.WarnContext(ctx, "claim webhook outbox failed", "error", err)
		}
		return
	}
	if len(tasks) == 0 {
		return
	}
	sem := make(chan struct{}, w.maxConcurrency)
	var wg sync.WaitGroup
	for _, task := range tasks {
		if ctx.Err() != nil {
			break
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(t storage.OutboxDeliveryTask) {
			defer wg.Done()
			defer func() { <-sem }()
			w.deliverOne(ctx, t)
		}(task)
	}
	wg.Wait()
	w.observeBacklog(ctx)
}

func (w *WebhookWorker) deliverOne(ctx context.Context, task storage.OutboxDeliveryTask) {
	target := extractTargetFromPayload(task.WorkspaceID, task.PayloadJSON)
	secret, err := w.secretBox.Open(task.WebhookID, task.SigningKeyEnvelope)
	if err != nil {
		w.recordPermanentFailure(ctx, task, target, "secret_unavailable")
		return
	}
	now := w.now()
	res := w.deliverer.Deliver(ctx, WebhookDeliveryRequest{
		URL:  task.TargetURL,
		Body: task.PayloadJSON,
		Headers: map[string]string{
			WebhookSignatureHeader: SignWebhookPayload(secret, now, task.PayloadJSON),
			WebhookTimestampHeader: strconv.FormatInt(now.Unix(), 10),
			WebhookEventHeader:     string(task.EventType),
			WebhookEventIDHeader:   task.EventID,
		},
	})
	outcome := w.buildOutcome(task, target, res, now)
	autoDisabled, recErr := w.store.RecordOutboxDeliveryOutcome(ctx, outcome)
	if recErr != nil && ctx.Err() == nil && w.logger != nil {
		w.logger.WarnContext(ctx, "record webhook outcome failed", "webhook_id", task.WebhookID)
	}
	w.recordDeliveryMetrics(outcome, res.Latency, autoDisabled)
}

func (w *WebhookWorker) buildOutcome(
	task storage.OutboxDeliveryTask,
	target domain.WebhookTarget,
	res WebhookDeliveryResult,
	now time.Time,
) storage.OutboxDeliveryOutcome {
	attempt := task.AttemptCount + 1
	var statusPtr *int
	if res.StatusCode > 0 {
		code := res.StatusCode
		statusPtr = &code
	}
	outcome := storage.OutboxDeliveryOutcome{
		OutboxID:     task.OutboxID,
		WebhookID:    task.WebhookID,
		WorkspaceID:  task.WorkspaceID,
		Target:       target,
		AttemptCount: attempt,
		StatusCode:   statusPtr,
		ErrorText:    summarizeDeliveryError(res),
		LatencyMs:    int(res.Latency.Milliseconds()),
	}
	kind := domain.ClassifyWebhookStatus(res.StatusCode)
	switch {
	case res.Error == WebhookErrorNone && kind == domain.WebhookOutcomeDelivered:
		outcome.Status = "delivered"
		outcome.ResetFailures = true
	case kind == domain.WebhookOutcomeRetry && attempt < task.MaxAttempts:
		outcome.Status = "pending"
		outcome.NextAttemptAt = now.Add(domain.NextWebhookRetryDelay(attempt, w.jitter()))
	default:
		outcome.Status = "dead_letter"
	}
	return outcome
}

func (w *WebhookWorker) recordPermanentFailure(
	ctx context.Context, task storage.OutboxDeliveryTask, target domain.WebhookTarget, errText string,
) {
	autoDisabled, _ := w.store.RecordOutboxDeliveryOutcome(ctx, storage.OutboxDeliveryOutcome{
		OutboxID:     task.OutboxID,
		WebhookID:    task.WebhookID,
		WorkspaceID:  task.WorkspaceID,
		Target:       target,
		Status:       "dead_letter",
		AttemptCount: task.AttemptCount + 1,
		ErrorText:    errText,
	})
	if w.metrics != nil {
		w.metrics.OutgoingFailed(true)
		if autoDisabled {
			w.metrics.OutgoingAutoDisabled()
		}
	}
}

func (w *WebhookWorker) recordDeliveryMetrics(outcome storage.OutboxDeliveryOutcome, latency time.Duration, autoDisabled bool) {
	if w.metrics == nil {
		return
	}
	switch outcome.Status {
	case "delivered":
		w.metrics.OutgoingDelivered(latency)
	case "pending":
		w.metrics.OutgoingRetried()
	case "dead_letter":
		w.metrics.OutgoingFailed(true)
	}
	if autoDisabled {
		w.metrics.OutgoingAutoDisabled()
	}
}

func (w *WebhookWorker) observeBacklog(ctx context.Context) {
	if w.metrics == nil {
		return
	}
	stats, err := w.store.OutboxStats(ctx)
	if err != nil {
		return
	}
	w.metrics.ObserveBacklog(stats.ActiveWebhooks, stats.PendingEvents, stats.OldestPendingAgeSeconds)
}

func extractTargetFromPayload(workspaceID string, payload []byte) domain.WebhookTarget {
	var env struct {
		Conversation domain.WebhookConversationRef `json:"conversation"`
	}
	target := domain.WebhookTarget{WorkspaceID: workspaceID}
	if err := json.Unmarshal(payload, &env); err != nil {
		return target
	}
	if env.Conversation.Type == "dm" {
		target.DMConversationID = env.Conversation.ID
	} else {
		target.ChannelID = env.Conversation.ID
	}
	return target
}
