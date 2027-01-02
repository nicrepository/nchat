package httpapi_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// exposingSidebarProvider is a deployment with individual receipts (issue #1226).
type exposingSidebarProvider struct {
	stubSidebarProvider
	contexts map[string]string
	failure  error
	asked    []string
}

func (s *exposingSidebarProvider) ExposureContexts(_ context.Context, workspaceID, userID, sessionID string) (map[string]string, error) {
	s.asked = append(s.asked, workspaceID+" "+userID+" "+sessionID)
	return s.contexts, s.failure
}

func TestSidebarHandler_CarriesAnExposureContextOnlyWhereGiven(t *testing.T) {
	data := service.SidebarData{
		Workspace: domain.Workspace{ID: "ws-1"},
		Channels:  []service.SidebarChannel{{Channel: domain.Channel{ID: "same-id"}}, {Channel: domain.Channel{ID: "c-2"}}},
		DMs:       []domain.DMConversationWithParticipantIDs{{DMConversation: domain.DMConversation{ID: "same-id"}}, {DMConversation: domain.DMConversation{ID: "d-2"}}},
	}
	get := func(svc interface {
		GetSidebar(context.Context, string) (service.SidebarData, error)
	}) *httptest.ResponseRecorder {
		rr := httptest.NewRecorder()
		sidebarRouter(makeTestValidator(t), svc).ServeHTTP(rr, authGet(t))
		return rr
	}

	// The capability closed, or a policy that allows none: the answer is the one
	// this endpoint always gave, to the byte.
	before := get(&stubSidebarProvider{data: data})
	closed := &exposingSidebarProvider{stubSidebarProvider: stubSidebarProvider{data: data}}
	if got := get(closed); got.Code != http.StatusOK || got.Body.String() != before.Body.String() || strings.Contains(got.Body.String(), "exposure") {
		t.Fatalf("closed: %d %s\nwant %s", got.Code, got.Body, before.Body)
	}

	open := &exposingSidebarProvider{stubSidebarProvider: stubSidebarProvider{data: data}, contexts: map[string]string{
		"channel\x00same-id": "of-the-channel", "dm\x00same-id": "of-the-dm", "dm\x00elsewhere": "not-listed"}}
	body := get(open).Body.String()
	channels, dms, _ := strings.Cut(body, `"dm_conversations"`)
	if strings.Count(channels, `"exposure_context":"of-the-channel"`) != 1 || strings.Count(dms, `"exposure_context":"of-the-dm"`) != 1 || strings.Count(body, "exposure_context") != 2 {
		t.Fatalf("body = %s", body)
	}
	// One question for the whole sidebar, about the session that asked.
	if len(open.asked) != 1 || !strings.HasPrefix(open.asked[0], "ws-1 ") || !strings.HasSuffix(open.asked[0], " "+testSessionID) {
		t.Fatalf("asked = %v", open.asked)
	}

	failing := &exposingSidebarProvider{stubSidebarProvider: stubSidebarProvider{data: data}, failure: errors.New("secret detail")}
	// Not knowing is not collecting, and it takes nothing else down with it.
	if got := get(failing); got.Code != http.StatusOK || got.Body.String() != before.Body.String() {
		t.Fatalf("failing: %d %s\nwant %s", got.Code, got.Body, before.Body)
	}
}
