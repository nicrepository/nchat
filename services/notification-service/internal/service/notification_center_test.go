package service

import (
	"context"
	"errors"
	"testing"

	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
)

type fakeNotificationCenterStore struct {
	summary      domain.NotificationSummary
	items        []domain.NotificationItem
	markedCount  int64
	lastLimit    int
	lastUnread   bool
	lastMarkedID string
	err          error
}

func (f *fakeNotificationCenterStore) Summary(_ context.Context, _ domain.Principal) (domain.NotificationSummary, error) {
	return f.summary, f.err
}

func (f *fakeNotificationCenterStore) List(_ context.Context, _ domain.Principal, limit int, unreadOnly bool) ([]domain.NotificationItem, error) {
	f.lastLimit = limit
	f.lastUnread = unreadOnly
	return f.items, f.err
}

func (f *fakeNotificationCenterStore) MarkRead(_ context.Context, _ domain.Principal, notificationID string) (domain.NotificationSummary, error) {
	f.lastMarkedID = notificationID
	return f.summary, f.err
}

func (f *fakeNotificationCenterStore) MarkAllRead(_ context.Context, _ domain.Principal) (int64, domain.NotificationSummary, error) {
	return f.markedCount, f.summary, f.err
}

func validPrincipal() domain.Principal {
	return domain.Principal{
		UserID:      "11111111-1111-4111-8111-111111111111",
		WorkspaceID: "22222222-2222-4222-8222-222222222222",
	}
}

func TestNotificationCenterServiceSummary(t *testing.T) {
	obs := observability.NewMetrics(observability.Config{ServiceName: "notification-service", MetricsEnabled: true})
	metrics := NewNotificationCenterMetrics(obs)
	store := &fakeNotificationCenterStore{summary: domain.NotificationSummary{UnreadCount: 5}}
	svc := NewNotificationCenterService(store, metrics)

	summary, err := svc.Summary(context.Background(), validPrincipal())
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if summary.UnreadCount != 5 {
		t.Fatalf("UnreadCount = %d, want 5", summary.UnreadCount)
	}

	if _, err := svc.Summary(context.Background(), domain.Principal{}); !errors.Is(err, domain.ErrUnauthenticated) {
		t.Fatalf("empty principal err = %v, want ErrUnauthenticated", err)
	}

	store.err = errors.New("boom")
	if _, err := svc.Summary(context.Background(), validPrincipal()); err == nil {
		t.Fatal("expected error from store")
	}
}

func TestNotificationCenterServiceListClampsLimit(t *testing.T) {
	store := &fakeNotificationCenterStore{}
	svc := NewNotificationCenterService(store, nil)

	if _, err := svc.List(context.Background(), validPrincipal(), 999, true); err != nil {
		t.Fatalf("List: %v", err)
	}
	if store.lastLimit != domain.MaxNotificationListLimit || !store.lastUnread {
		t.Fatalf("got limit=%d unread=%v, want limit=%d unread=true", store.lastLimit, store.lastUnread, domain.MaxNotificationListLimit)
	}

	if _, err := svc.List(context.Background(), validPrincipal(), 0, false); err != nil {
		t.Fatalf("List: %v", err)
	}
	if store.lastLimit != domain.DefaultNotificationListLimit || store.lastUnread {
		t.Fatalf("got limit=%d unread=%v, want default limit", store.lastLimit, store.lastUnread)
	}
}

func TestNotificationCenterServiceMarkReadValidatesID(t *testing.T) {
	store := &fakeNotificationCenterStore{summary: domain.NotificationSummary{UnreadCount: 2}}
	svc := NewNotificationCenterService(store, nil)

	if _, err := svc.MarkRead(context.Background(), validPrincipal(), "not-a-uuid"); !errors.Is(err, domain.ErrInvalidNotificationID) {
		t.Fatalf("err = %v, want ErrInvalidNotificationID", err)
	}
	if _, err := svc.MarkRead(context.Background(), validPrincipal(), "00000000-0000-0000-0000-000000000000"); !errors.Is(err, domain.ErrInvalidNotificationID) {
		t.Fatalf("nil uuid err = %v, want ErrInvalidNotificationID", err)
	}

	validID := "33333333-3333-4333-8333-333333333333"
	summary, err := svc.MarkRead(context.Background(), validPrincipal(), validID)
	if err != nil {
		t.Fatalf("MarkRead: %v", err)
	}
	if summary.UnreadCount != 2 || store.lastMarkedID != validID {
		t.Fatalf("unexpected result summary=%+v lastMarkedID=%q", summary, store.lastMarkedID)
	}
}

func TestNotificationCenterServiceMarkAllRead(t *testing.T) {
	store := &fakeNotificationCenterStore{markedCount: 3, summary: domain.NotificationSummary{UnreadCount: 0}}
	svc := NewNotificationCenterService(store, nil)

	marked, summary, err := svc.MarkAllRead(context.Background(), validPrincipal())
	if err != nil {
		t.Fatalf("MarkAllRead: %v", err)
	}
	if marked != 3 || summary.UnreadCount != 0 {
		t.Fatalf("marked=%d summary=%+v", marked, summary)
	}
}
