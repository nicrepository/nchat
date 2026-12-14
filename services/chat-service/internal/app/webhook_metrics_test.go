package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/observability"
)

func TestWebhookMetrics_NilAndRecording(t *testing.T) {
	if newWebhookMetrics(nil) != nil {
		t.Fatal("expected nil webhookMetrics when registry is nil")
	}

	var nilMetrics *webhookMetrics
	nilMetrics.IncomingAccepted()
	nilMetrics.IncomingRejected("invalid_secret")
	nilMetrics.IncomingRateLimited("ip")
	nilMetrics.OutgoingEnqueued("message.created", 2)
	nilMetrics.OutgoingDelivered(50 * time.Millisecond)
	nilMetrics.OutgoingFailed(true)
	nilMetrics.OutgoingRetried()
	nilMetrics.OutgoingAutoDisabled()
	nilMetrics.ObserveBacklog(1, 2, 3)

	registry := observability.NewMetrics(observability.Config{
		ServiceName:    "chat-service",
		MetricsEnabled: true,
	})
	m := newWebhookMetrics(registry)
	if m == nil {
		t.Fatal("expected non-nil webhookMetrics")
	}

	m.IncomingAccepted()
	m.IncomingRejected("invalid_secret")
	m.IncomingRateLimited("workspace")
	m.OutgoingEnqueued("message.created", 3)
	m.OutgoingEnqueued("message.created", 0)
	m.OutgoingDelivered(25 * time.Millisecond)
	m.OutgoingFailed(false)
	m.OutgoingFailed(true)
	m.OutgoingRetried()
	m.OutgoingAutoDisabled()
	m.ObserveBacklog(4, 7, 12.5)

	rec := httptest.NewRecorder()
	registry.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/metrics status = %d, want 200", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`chat_webhook_incoming_accepted_total 1`,
		`chat_webhook_incoming_rejected_total{reason="invalid_secret"} 1`,
		`chat_webhook_incoming_rate_limited_total{scope="workspace"} 1`,
		`chat_webhook_events_enqueued_total{event_type="message.created"} 3`,
		`chat_webhook_deliveries_succeeded_total 1`,
		`chat_webhook_deliveries_failed_total{permanent="false"} 1`,
		`chat_webhook_deliveries_failed_total{permanent="true"} 1`,
		`chat_webhook_delivery_retries_total 1`,
		`chat_webhook_auto_disabled_total 1`,
		`chat_webhooks_active 4`,
		`chat_webhook_outbox_pending 7`,
		`chat_webhook_outbox_oldest_pending_age_seconds 12.5`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics output missing %q", want)
		}
	}
}
