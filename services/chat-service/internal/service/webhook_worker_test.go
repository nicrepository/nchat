package service

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func TestWebhookWorker_DeliveryRetriesPermanentAndConcurrency(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	box := newTestSecretBox(t)
	sealed, err := box.Seal("wh-1", "nchat_whk_secret")
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(domain.WebhookEnvelope{
		ID: "evt_1", Type: domain.WebhookEventMessageCreated, Version: "1",
		OccurredAt: now, WorkspaceID: "ws-1",
		Conversation: domain.WebhookConversationRef{ID: "ch-1", Type: "channel"},
		Data:         map[string]any{"message_id": "m-1"},
	})

	runCase := func(t *testing.T, attempt, maxAttempts int, result WebhookDeliveryResult, autoDisable bool) storage.OutboxDeliveryOutcome {
		t.Helper()
		store := newFakeWebhookStore()
		store.autoDisable = autoDisable
		store.claimed = []storage.OutboxDeliveryTask{{
			OutboxID: "ob-1", EventID: "evt_1", WebhookID: "wh-1", WorkspaceID: "ws-1",
			EventType: domain.WebhookEventMessageCreated, TargetURL: "https://hooks.example.com/1",
			SigningKeyEnvelope: sealed, PayloadJSON: payload, AttemptCount: attempt, MaxAttempts: maxAttempts,
		}}
		del := &fakeDeliverer{respond: func(req WebhookDeliveryRequest) WebhookDeliveryResult {
			if err := VerifyWebhookSignature("nchat_whk_secret", req.Headers[WebhookSignatureHeader], req.Headers[WebhookTimestampHeader], req.Body, now, WebhookSignatureTolerance); err != nil {
				t.Fatalf("invalid signature sent by worker: %v", err)
			}
			return result
		}}
		w := NewWebhookWorker(store, box, del, nil, nil)
		w.now = func() time.Time { return now }
		w.jitter = func() float64 { return 0.5 }
		w.ProcessOnce(context.Background())
		if len(store.outcomes) != 1 {
			t.Fatalf("expected 1 outcome, got %d", len(store.outcomes))
		}
		return store.outcomes[0]
	}

	t.Run("2xx marks delivered and resets failures", func(t *testing.T) {
		out := runCase(t, 0, 5, WebhookDeliveryResult{StatusCode: 200, Latency: 5 * time.Millisecond}, false)
		if out.Status != "delivered" || !out.ResetFailures || out.AttemptCount != 1 {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("429 schedules retry with backoff", func(t *testing.T) {
		out := runCase(t, 0, 5, WebhookDeliveryResult{StatusCode: 429}, false)
		if out.Status != "pending" || !out.NextAttemptAt.Equal(now.Add(30*time.Second)) {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("5xx schedules retry", func(t *testing.T) {
		out := runCase(t, 1, 5, WebhookDeliveryResult{StatusCode: 503}, false)
		if out.Status != "pending" || !out.NextAttemptAt.Equal(now.Add(time.Minute)) {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("timeout schedules retry", func(t *testing.T) {
		out := runCase(t, 0, 5, WebhookDeliveryResult{Error: WebhookErrorTimeout}, false)
		if out.Status != "pending" || out.ErrorText != string(WebhookErrorTimeout) {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("4xx permanent goes directly to dead_letter", func(t *testing.T) {
		out := runCase(t, 0, 5, WebhookDeliveryResult{StatusCode: 404}, false)
		if out.Status != "dead_letter" {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("exhausted retries go to dead_letter", func(t *testing.T) {
		out := runCase(t, 4, 5, WebhookDeliveryResult{StatusCode: 500}, true)
		if out.Status != "dead_letter" || out.AttemptCount != 5 {
			t.Fatalf("got %+v", out)
		}
	})

	t.Run("concurrent batch respects semaphore", func(t *testing.T) {
		store := newFakeWebhookStore()
		for i := 0; i < 6; i++ {
			store.claimed = append(store.claimed, storage.OutboxDeliveryTask{
				OutboxID: "ob", EventID: "evt", WebhookID: "wh-1", WorkspaceID: "ws-1",
				EventType: domain.WebhookEventMessageCreated, TargetURL: "https://hooks.example.com/1",
				SigningKeyEnvelope: sealed, PayloadJSON: payload, MaxAttempts: 5,
			})
		}
		var inFlight, maxInFlight atomic.Int32
		del := &fakeDeliverer{respond: func(WebhookDeliveryRequest) WebhookDeliveryResult {
			cur := inFlight.Add(1)
			for prev := maxInFlight.Load(); cur > prev; prev = maxInFlight.Load() {
				if maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(15 * time.Millisecond)
			inFlight.Add(-1)
			return WebhookDeliveryResult{StatusCode: 200}
		}}
		w := NewWebhookWorker(store, box, del, nil, nil)
		w.maxConcurrency = 2
		w.ProcessOnce(context.Background())
		if maxInFlight.Load() > 2 || len(store.outcomes) != 6 {
			t.Fatalf("maxInFlight=%d outcomes=%d", maxInFlight.Load(), len(store.outcomes))
		}
	})

	t.Run("metrics, backlog, run loop, jitter and permanent failure", func(t *testing.T) {
		store := newFakeWebhookStore()
		metrics := &fakeWebhookMetrics{}
		badSealed := "invalid-envelope"
		store.claimed = []storage.OutboxDeliveryTask{{
			OutboxID: "ob-bad", EventID: "evt-bad", WebhookID: "wh-1", WorkspaceID: "ws-1",
			EventType: domain.WebhookEventMessageCreated, TargetURL: "https://hooks.example.com/1",
			SigningKeyEnvelope: badSealed, PayloadJSON: payload, AttemptCount: 0, MaxAttempts: 5,
		}}
		w := NewWebhookWorker(store, box, &fakeDeliverer{}, metrics, nil)
		w.pollInterval = 5 * time.Millisecond
		w.maxConcurrency = 2
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			w.Run(ctx)
		}()
		deadline := time.After(time.Second)
		for {
			store.mu.Lock()
			outcomesLen := len(store.outcomes)
			store.mu.Unlock()
			if outcomesLen == 1 {
				break
			}
			select {
			case <-deadline:
				cancel()
				<-done
				t.Fatal("timed out waiting for worker Run to process task")
			case <-time.After(5 * time.Millisecond):
			}
		}
		cancel()
		<-done
		if metrics.failedPermanent == 0 || metrics.backlogCalls == 0 {
			t.Fatalf("expected permanent failure and backlog metrics, got %+v", metrics)
		}
		j := cryptoJitter()
		if j < 0 || j >= 1 {
			t.Fatalf("unexpected jitter %v", j)
		}
		w.recordDeliveryMetrics(storage.OutboxDeliveryOutcome{Status: "delivered"}, time.Millisecond, false)
		w.recordDeliveryMetrics(storage.OutboxDeliveryOutcome{Status: "pending"}, time.Millisecond, false)
		w.recordDeliveryMetrics(storage.OutboxDeliveryOutcome{Status: "dead_letter"}, time.Millisecond, true)
		if metrics.delivered != 1 || metrics.retried != 1 || metrics.autoDisabled != 1 {
			t.Fatalf("unexpected metrics counts: %+v", metrics)
		}
	})
}

func TestOutboxWebhookEnqueuer_RecordsEnvelope(t *testing.T) {
	store := newFakeWebhookStore()
	enq := NewOutboxWebhookEnqueuer(store, nil, nil)
	enq.EnqueueConversationEvent(context.Background(), EnqueueConversationWebhookInput{
		WorkspaceID: "ws-1", ChannelID: "ch-1", EventType: domain.WebhookEventMessageCreated,
		OriginMessageID: "msg-1", Data: map[string]any{"message_id": "msg-1"},
	})
	if len(store.outbox) != 1 || store.outbox[0].EventType != domain.WebhookEventMessageCreated || store.outbox[0].OriginMessageID != "msg-1" {
		t.Fatalf("unexpected outbox entries: %+v", store.outbox)
	}
}
