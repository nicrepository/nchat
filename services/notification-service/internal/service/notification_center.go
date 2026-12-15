package service

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
)

// NotificationCenterStore is the persistence contract required by NotificationCenterService.
type NotificationCenterStore interface {
	Summary(ctx context.Context, principal domain.Principal) (domain.NotificationSummary, error)
	List(ctx context.Context, principal domain.Principal, limit int, unreadOnly bool) ([]domain.NotificationItem, error)
	MarkRead(ctx context.Context, principal domain.Principal, notificationID string) (domain.NotificationSummary, error)
	MarkAllRead(ctx context.Context, principal domain.Principal) (int64, domain.NotificationSummary, error)
}

// NotificationCenterMetrics exports low-cardinality latency and error counters
// for the Notification Center summary read path.
type NotificationCenterMetrics struct {
	summaryDuration prometheus.Histogram
	summaryErrors   prometheus.Counter
}

// NewNotificationCenterMetrics registers Notification Center collectors on obsMetrics.
func NewNotificationCenterMetrics(obsMetrics *observability.Metrics) *NotificationCenterMetrics {
	m := &NotificationCenterMetrics{
		summaryDuration: prometheus.NewHistogram(prometheus.HistogramOpts{
			Name:    "nchat_notification_center_summary_duration_seconds",
			Help:    "Duration of Notification Center summary queries.",
			Buckets: prometheus.DefBuckets,
		}),
		summaryErrors: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "nchat_notification_center_summary_errors_total",
			Help: "Total errors querying Notification Center summary.",
		}),
	}
	obsMetrics.Register(m.summaryDuration, m.summaryErrors)
	return m
}

// NotificationCenterService serves the Notification Center read/mark-read use cases.
type NotificationCenterService struct {
	store   NotificationCenterStore
	metrics *NotificationCenterMetrics
}

// NewNotificationCenterService builds a NotificationCenterService.
func NewNotificationCenterService(
	store NotificationCenterStore, metrics *NotificationCenterMetrics,
) *NotificationCenterService {
	return &NotificationCenterService{store: store, metrics: metrics}
}

func validatePrincipal(principal domain.Principal) error {
	if principal.UserID == "" || principal.WorkspaceID == "" {
		return domain.ErrUnauthenticated
	}
	return nil
}

// Summary returns the authoritative unread count for principal.
func (s *NotificationCenterService) Summary(
	ctx context.Context, principal domain.Principal,
) (domain.NotificationSummary, error) {
	if err := validatePrincipal(principal); err != nil {
		return domain.NotificationSummary{}, err
	}
	started := time.Now()
	summary, err := s.store.Summary(ctx, principal)
	if s.metrics != nil {
		s.metrics.summaryDuration.Observe(time.Since(started).Seconds())
		if err != nil {
			s.metrics.summaryErrors.Inc()
		}
	}
	return summary, err
}

// List returns the principal's newest relevant notifications.
func (s *NotificationCenterService) List(
	ctx context.Context, principal domain.Principal, limit int, unreadOnly bool,
) ([]domain.NotificationItem, error) {
	if err := validatePrincipal(principal); err != nil {
		return nil, err
	}
	return s.store.List(ctx, principal, domain.NormalizeNotificationListLimit(limit), unreadOnly)
}

// MarkRead marks a single notification owned by principal as read.
func (s *NotificationCenterService) MarkRead(
	ctx context.Context, principal domain.Principal, notificationID string,
) (domain.NotificationSummary, error) {
	if err := validatePrincipal(principal); err != nil {
		return domain.NotificationSummary{}, err
	}
	parsed, err := uuid.Parse(notificationID)
	if err != nil || parsed == uuid.Nil {
		return domain.NotificationSummary{}, domain.ErrInvalidNotificationID
	}
	return s.store.MarkRead(ctx, principal, parsed.String())
}

// MarkAllRead marks all unread relevant notifications owned by principal as read.
func (s *NotificationCenterService) MarkAllRead(
	ctx context.Context, principal domain.Principal,
) (int64, domain.NotificationSummary, error) {
	if err := validatePrincipal(principal); err != nil {
		return 0, domain.NotificationSummary{}, err
	}
	return s.store.MarkAllRead(ctx, principal)
}
