package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	platformlog "github.com/nicrepository/nchat/libs/go/platform/log"
	"github.com/nicrepository/nchat/services/notification-service/internal/domain"
)

type fakeNotificationCenterService struct {
	principals   []domain.Principal
	summary      domain.NotificationSummary
	items        []domain.NotificationItem
	markedCount  int64
	lastLimit    int
	lastUnread   bool
	lastMarkedID string
	err          error
}

func (f *fakeNotificationCenterService) Summary(
	_ context.Context, principal domain.Principal,
) (domain.NotificationSummary, error) {
	f.principals = append(f.principals, principal)
	return f.summary, f.err
}

func (f *fakeNotificationCenterService) List(
	_ context.Context, principal domain.Principal, limit int, unreadOnly bool,
) ([]domain.NotificationItem, error) {
	f.principals = append(f.principals, principal)
	f.lastLimit = limit
	f.lastUnread = unreadOnly
	return f.items, f.err
}

func (f *fakeNotificationCenterService) MarkRead(
	_ context.Context, principal domain.Principal, notificationID string,
) (domain.NotificationSummary, error) {
	f.principals = append(f.principals, principal)
	f.lastMarkedID = notificationID
	return f.summary, f.err
}

func (f *fakeNotificationCenterService) MarkAllRead(
	_ context.Context, principal domain.Principal,
) (int64, domain.NotificationSummary, error) {
	f.principals = append(f.principals, principal)
	return f.markedCount, f.summary, f.err
}

func newNotificationCenterTestRouter(svc notificationCenterService, authenticated bool) http.Handler {
	validator := fakeValidator{identity: tokenIdentity{UserID: ownerUser, SessionID: ownerSession}}
	if !authenticated {
		validator = fakeValidator{err: errors.New("invalid token")}
	}
	resolver := &fakeResolver{
		principals: map[string]domain.Principal{
			ownerUser: {UserID: ownerUser, WorkspaceID: ownerWorkspace},
		},
	}
	return NewRouter(
		testConfig(),
		platformlog.New("notification-service", "test"),
		WithNotificationCenter(validator, resolver, NewNotificationCenterHandler(svc)),
	)
}

func TestNotificationCenterRoutesRequireAuthentication(t *testing.T) {
	svc := &fakeNotificationCenterService{}
	router := newNotificationCenterTestRouter(svc, false)

	cases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, RouteNotificationSummary},
		{http.MethodGet, RouteNotifications},
		{http.MethodPost, "/api/notifications/" + ownedSubscript + "/read"},
		{http.MethodPost, RouteNotificationsReadAll},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		if res.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s status = %d, want 401", tc.method, tc.path, res.Code)
		}
	}
}

func TestNotificationCenterSummaryIgnoresQueryParamsAndScopesToPrincipal(t *testing.T) {
	svc := &fakeNotificationCenterService{
		summary: domain.NotificationSummary{
			UnreadCount: 7,
			ByPriority:  domain.PriorityCounts{High: 2, Normal: 4, Low: 1},
		},
	}
	router := newNotificationCenterTestRouter(svc, true)

	req := httptest.NewRequest(
		http.MethodGet,
		RouteNotificationSummary+"?recipient_user_id="+otherUser+"&workspace_id="+otherWorkspace,
		nil,
	)
	req.Header.Set("Authorization", "Bearer valid-token")
	res := httptest.NewRecorder()
	router.ServeHTTP(res, req)

	if res.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.Code, res.Body.String())
	}
	if len(svc.principals) != 1 || svc.principals[0].UserID != ownerUser || svc.principals[0].WorkspaceID != ownerWorkspace {
		t.Fatalf("principal = %+v, want ownerUser/ownerWorkspace", svc.principals)
	}
	var env struct {
		Data notificationSummaryView `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if env.Data.UnreadCount != 7 || env.Data.ByPriority.High != 2 || env.Data.ByPriority.Normal != 4 || env.Data.ByPriority.Low != 1 {
		t.Fatalf("unexpected summary payload: %+v", env.Data)
	}
}

func TestNotificationCenterListParsesParamsAndRejectsInvalid(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	svc := &fakeNotificationCenterService{
		items: []domain.NotificationItem{
			{
				ID:                ownedSubscript,
				Kind:              "mention",
				Priority:          "high",
				SourceType:        "message",
				MessageID:         "77777777-7777-4777-8777-777777777777",
				ChannelID:         "88888888-8888-4888-8888-888888888888",
				OccurredAt:        now,
				SenderID:          "99999999-9999-4999-8999-999999999999",
				SenderDisplayName: "Alice",
				SenderAvatarURL:   "/api/files/avatar.png",
				ConversationName:  "#geral",
				BodyPreview:       "Bom dia @Bob",
				HasAttachments:    true,
			},
		},
	}
	router := newNotificationCenterTestRouter(svc, true)

	req := httptest.NewRequest(http.MethodGet, RouteNotifications+"?limit=15&unread_only=true", nil)
	req.Header.Set("Authorization", "Bearer valid-token")
	res := httptest.NewRecorder()
	router.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.Code)
	}
	if svc.lastLimit != 15 || !svc.lastUnread {
		t.Fatalf("limit=%d unread=%v, want 15/true", svc.lastLimit, svc.lastUnread)
	}
	var env struct {
		Data notificationListView `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(env.Data.Notifications) != 1 || env.Data.Notifications[0].SenderDisplayName != "Alice" ||
		env.Data.Notifications[0].ConversationName != "#geral" ||
		env.Data.Notifications[0].BodyPreview != "Bom dia @Bob" ||
		!env.Data.Notifications[0].HasAttachments {
		t.Fatalf("unexpected notification payload: %+v", env.Data.Notifications)
	}

	for _, bad := range []string{"?limit=abc", "?limit=0", "?unread_only=maybe"} {
		badReq := httptest.NewRequest(http.MethodGet, RouteNotifications+bad, nil)
		badReq.Header.Set("Authorization", "Bearer valid-token")
		badRes := httptest.NewRecorder()
		router.ServeHTTP(badRes, badReq)
		if badRes.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d, want 400", bad, badRes.Code)
		}
	}
}

func TestNotificationCenterMarkReadAndMarkAllRead(t *testing.T) {
	svc := &fakeNotificationCenterService{
		markedCount: 3,
		summary:     domain.NotificationSummary{UnreadCount: 0},
	}
	router := newNotificationCenterTestRouter(svc, true)

	// Invalid UUID returns 400.
	badReq := httptest.NewRequest(http.MethodPost, "/api/notifications/not-uuid/read", nil)
	badReq.Header.Set("Authorization", "Bearer valid-token")
	badRes := httptest.NewRecorder()
	router.ServeHTTP(badRes, badReq)
	if badRes.Code != http.StatusBadRequest {
		t.Fatalf("invalid id status = %d, want 400", badRes.Code)
	}

	// Not found / cross-owner returns 404.
	svc.err = domain.ErrNotificationNotFound
	missingReq := httptest.NewRequest(http.MethodPost, "/api/notifications/"+ownedSubscript+"/read", nil)
	missingReq.Header.Set("Authorization", "Bearer valid-token")
	missingRes := httptest.NewRecorder()
	router.ServeHTTP(missingRes, missingReq)
	if missingRes.Code != http.StatusNotFound {
		t.Fatalf("not found status = %d, want 404", missingRes.Code)
	}

	// Happy path MarkRead.
	svc.err = nil
	okReq := httptest.NewRequest(http.MethodPost, "/api/notifications/"+ownedSubscript+"/read", nil)
	okReq.Header.Set("Authorization", "Bearer valid-token")
	okRes := httptest.NewRecorder()
	router.ServeHTTP(okRes, okReq)
	if okRes.Code != http.StatusOK || svc.lastMarkedID != ownedSubscript {
		t.Fatalf("mark read status=%d markedID=%q", okRes.Code, svc.lastMarkedID)
	}

	// Happy path MarkAllRead.
	allReq := httptest.NewRequest(http.MethodPost, RouteNotificationsReadAll, nil)
	allReq.Header.Set("Authorization", "Bearer valid-token")
	allRes := httptest.NewRecorder()
	router.ServeHTTP(allRes, allReq)
	if allRes.Code != http.StatusOK {
		t.Fatalf("mark all read status = %d, want 200", allRes.Code)
	}
}
