package app

import (
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/prometheus/client_golang/prometheus"
)

type webhookMetrics struct {
	activeWebhooks     prometheus.Gauge
	pendingEvents      prometheus.Gauge
	oldestPendingAge   prometheus.Gauge
	enqueued           *prometheus.CounterVec
	delivered          prometheus.Counter
	failed             *prometheus.CounterVec
	retries            prometheus.Counter
	autoDisabled       prometheus.Counter
	deliveryLatency    prometheus.Histogram
	incomingAccepted   prometheus.Counter
	incomingRejected   *prometheus.CounterVec
	incomingRateLimits *prometheus.CounterVec
}

func newWebhookMetrics(registry *observability.Metrics) *webhookMetrics {
	if registry == nil {
		return nil
	}
	m := &webhookMetrics{
		activeWebhooks:     prometheus.NewGauge(prometheus.GaugeOpts{Name: "chat_webhooks_active", Help: "Active, non-auto-disabled conversation webhooks in PostgreSQL."}),
		pendingEvents:      prometheus.NewGauge(prometheus.GaugeOpts{Name: "chat_webhook_outbox_pending", Help: "Pending or processing outgoing webhook deliveries in the outbox."}),
		oldestPendingAge:   prometheus.NewGauge(prometheus.GaugeOpts{Name: "chat_webhook_outbox_oldest_pending_age_seconds", Help: "Age in seconds of the oldest pending outgoing webhook delivery."}),
		enqueued:           prometheus.NewCounterVec(prometheus.CounterOpts{Name: "chat_webhook_events_enqueued_total", Help: "Outgoing webhook events enqueued by event type."}, []string{"event_type"}),
		delivered:          prometheus.NewCounter(prometheus.CounterOpts{Name: "chat_webhook_deliveries_succeeded_total", Help: "Successful outgoing webhook deliveries (2xx)."}),
		failed:             prometheus.NewCounterVec(prometheus.CounterOpts{Name: "chat_webhook_deliveries_failed_total", Help: "Failed outgoing webhook deliveries."}, []string{"permanent"}),
		retries:            prometheus.NewCounter(prometheus.CounterOpts{Name: "chat_webhook_delivery_retries_total", Help: "Scheduled outgoing webhook delivery retries."}),
		autoDisabled:       prometheus.NewCounter(prometheus.CounterOpts{Name: "chat_webhook_auto_disabled_total", Help: "Outgoing webhooks automatically disabled after repeated failures."}),
		deliveryLatency:    prometheus.NewHistogram(prometheus.HistogramOpts{Name: "chat_webhook_delivery_duration_seconds", Help: "Outgoing webhook HTTP delivery latency in seconds."}),
		incomingAccepted:   prometheus.NewCounter(prometheus.CounterOpts{Name: "chat_webhook_incoming_accepted_total", Help: "Accepted incoming webhook deliveries."}),
		incomingRejected:   prometheus.NewCounterVec(prometheus.CounterOpts{Name: "chat_webhook_incoming_rejected_total", Help: "Rejected incoming webhook deliveries by category."}, []string{"reason"}),
		incomingRateLimits: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "chat_webhook_incoming_rate_limited_total", Help: "Incoming webhook requests rejected by rate limits."}, []string{"scope"}),
	}
	if !registry.Register(
		m.activeWebhooks, m.pendingEvents, m.oldestPendingAge, m.enqueued,
		m.delivered, m.failed, m.retries, m.autoDisabled, m.deliveryLatency,
		m.incomingAccepted, m.incomingRejected, m.incomingRateLimits,
	) {
		return nil
	}
	return m
}

func (m *webhookMetrics) IncomingAccepted() {
	if m != nil {
		m.incomingAccepted.Inc()
	}
}

func (m *webhookMetrics) IncomingRejected(reason string) {
	if m != nil {
		m.incomingRejected.WithLabelValues(reason).Inc()
	}
}

func (m *webhookMetrics) IncomingRateLimited(scope string) {
	if m != nil {
		m.incomingRateLimits.WithLabelValues(scope).Inc()
	}
}

func (m *webhookMetrics) OutgoingEnqueued(eventType string, count int) {
	if m != nil && count > 0 {
		m.enqueued.WithLabelValues(eventType).Add(float64(count))
	}
}

func (m *webhookMetrics) OutgoingDelivered(latency time.Duration) {
	if m != nil {
		m.delivered.Inc()
		m.deliveryLatency.Observe(latency.Seconds())
	}
}

func (m *webhookMetrics) OutgoingFailed(permanent bool) {
	if m == nil {
		return
	}
	label := "false"
	if permanent {
		label = "true"
	}
	m.failed.WithLabelValues(label).Inc()
}

func (m *webhookMetrics) OutgoingRetried() {
	if m != nil {
		m.retries.Inc()
	}
}

func (m *webhookMetrics) OutgoingAutoDisabled() {
	if m != nil {
		m.autoDisabled.Inc()
	}
}

func (m *webhookMetrics) ObserveBacklog(active, pending int64, oldestAgeSeconds float64) {
	if m == nil {
		return
	}
	m.activeWebhooks.Set(float64(active))
	m.pendingEvents.Set(float64(pending))
	m.oldestPendingAge.Set(oldestAgeSeconds)
}
