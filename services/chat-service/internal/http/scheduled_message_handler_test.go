package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// Issue #1367: the scheduled-message routes as a client sees them.

type scheduledWorkspace struct{}

func (scheduledWorkspace) GetDefaultWorkspace(context.Context) (domain.Workspace, error) {
	return domain.Workspace{ID: "ws"}, nil
}

type scheduledLimiter struct{ deny bool }

func (l scheduledLimiter) AllowActionWithLimit(context.Context, string, string, int, int) (bool, error) {
	return !l.deny, nil
}

type fakeScheduledManager struct {
	scheduled service.ScheduleMessageInput
	updated   service.UpdateScheduledMessageInput
	err       error
	cancelled string
}

func (f *fakeScheduledManager) Schedule(_ context.Context, in service.ScheduleMessageInput) (domain.ScheduledMessage, error) {
	f.scheduled = in
	return domain.ScheduledMessage{ID: "s1", TargetType: in.TargetType, TargetID: in.TargetID, BodyText: in.BodyText,
		BodyFormat: in.BodyFormat, Priority: "standard", SendAt: in.SendAt, Status: "scheduled"}, f.err
}

func (f *fakeScheduledManager) List(context.Context, string, string, string, string) ([]domain.ScheduledMessage, error) {
	return []domain.ScheduledMessage{{ID: "s1", Status: "failed", FailureReason: "no_access",
		ScheduledExtras: domain.ScheduledExtras{ParentMessageID: "p", AttachmentIDs: []string{"f1", "gone"}},
		Attachments:     []domain.MessageAttachment{{ID: "f1", Filename: "foto.png"}}, Parent: &domain.MessageReference{}}}, f.err
}

func (f *fakeScheduledManager) Update(_ context.Context, in service.UpdateScheduledMessageInput) (domain.ScheduledMessage, error) {
	f.updated = in
	return domain.ScheduledMessage{}, f.err
}

func (f *fakeScheduledManager) Cancel(_ context.Context, id, _ string) error {
	f.cancelled = id
	return f.err
}

func (f *fakeScheduledManager) SendNow(context.Context, string, string) (domain.Message, error) {
	return domain.Message{}, f.err
}

const scheduledTestTarget = "a1000000-0000-4000-8000-000000000001"

func scheduledRequest(method, target, user, body string) *http.Request {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if user != "" {
		r = r.WithContext(context.WithValue(r.Context(), ctxKeyUserID, user))
	}
	return r
}

func serveScheduled(h *ScheduledMessageHandler, r *http.Request) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+RouteChannelScheduledMessages, h.CreateChannel)
	mux.HandleFunc("GET "+RouteDMScheduledMessages, h.ListDM)
	mux.HandleFunc("DELETE "+RouteScheduledMessage, h.Cancel)
	mux.HandleFunc("PATCH "+RouteScheduledMessage, h.Update)
	mux.HandleFunc("POST "+RouteScheduledMessageSend, h.SendNow)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func errorCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	return body.Error.Code
}

func TestScheduledCreateTakesTheAuthorFromTheSession(t *testing.T) {
	mgr := &fakeScheduledManager{}
	h := NewScheduledMessageHandler(scheduledWorkspace{}, mgr, scheduledLimiter{})
	w := serveScheduled(h, scheduledRequest(http.MethodPost, "/api/chat/channels/"+scheduledTestTarget+"/scheduled-messages", "u1",
		`{"body_text":"oi","body_format":"v3","send_at":"2026-12-24T12:00:00Z"}`))
	if w.Code != http.StatusCreated {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	want := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	if mgr.scheduled.SenderID != "u1" || mgr.scheduled.WorkspaceID != "ws" || mgr.scheduled.TargetType != "channel" ||
		mgr.scheduled.TargetID != scheduledTestTarget || !mgr.scheduled.SendAt.Equal(want) {
		t.Fatalf("scheduled %+v", mgr.scheduled)
	}
	if !strings.Contains(w.Body.String(), `"send_at":"2026-12-24T12:00:00Z"`) || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("body %s headers %v", w.Body, w.Header())
	}
}

func TestScheduledRoutesRefuse(t *testing.T) {
	create := "/api/chat/channels/" + scheduledTestTarget + "/scheduled-messages"
	valid := `{"body_text":"oi","body_format":"v3","send_at":"2026-12-24T12:00:00Z"}`
	cases := []struct {
		name     string
		req      *http.Request
		mgrErr   error
		deny     bool
		wantCode int
		wantErr  string
	}{
		{"no session", scheduledRequest(http.MethodPost, create, "", valid), nil, false, http.StatusUnauthorized, ""},
		{"bad time", scheduledRequest(http.MethodPost, create, "u1", `{"body_text":"oi","send_at":"amanhã"}`), nil, false, http.StatusBadRequest, ""},
		{"unknown field", scheduledRequest(http.MethodPost, create, "u1", `{"body_text":"oi","send_at":"2026-12-24T12:00:00Z","sender_id":"x"}`), nil, false, http.StatusBadRequest, ""},
		{"rate limited", scheduledRequest(http.MethodPost, create, "u1", valid), nil, true, http.StatusTooManyRequests, ""},
		{"cap", scheduledRequest(http.MethodPost, create, "u1", valid), domain.ErrScheduledLimit, false, http.StatusConflict, errCodeScheduledLimit},
		{"someone else's", scheduledRequest(http.MethodDelete, "/api/chat/scheduled-messages/"+scheduledTestTarget, "u1", ""), domain.ErrNotFound, false, http.StatusNotFound, ""},
		{"being sent", scheduledRequest(http.MethodDelete, "/api/chat/scheduled-messages/"+scheduledTestTarget, "u1", ""), domain.ErrScheduledSending, false, http.StatusConflict, errCodeScheduledSending},
		{"bad id", scheduledRequest(http.MethodDelete, "/api/chat/scheduled-messages/nope", "u1", ""), nil, false, http.StatusBadRequest, ""},
		{"send now, blocked link", scheduledRequest(http.MethodPost, "/api/chat/scheduled-messages/"+scheduledTestTarget+"/send", "u1", ""), domain.ErrMaliciousURL, false, http.StatusForbidden, errCodeMaliciousURL},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := NewScheduledMessageHandler(scheduledWorkspace{}, &fakeScheduledManager{err: tc.mgrErr}, scheduledLimiter{deny: tc.deny})
			w := serveScheduled(h, tc.req)
			if w.Code != tc.wantCode || (tc.wantErr != "" && errorCode(t, w) != tc.wantErr) {
				t.Fatalf("status %d code %q, want %d %q: %s", w.Code, errorCode(t, w), tc.wantCode, tc.wantErr, w.Body)
			}
		})
	}
}

func TestScheduledListAndCancel(t *testing.T) {
	mgr := &fakeScheduledManager{}
	h := NewScheduledMessageHandler(scheduledWorkspace{}, mgr, scheduledLimiter{})
	w := serveScheduled(h, scheduledRequest(http.MethodGet, "/api/chat/dm/"+scheduledTestTarget+"/scheduled-messages", "u1", ""))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"failure_reason":"no_access"`) {
		t.Fatalf("list %d %s", w.Code, w.Body)
	}
	w = serveScheduled(h, scheduledRequest(http.MethodDelete, "/api/chat/scheduled-messages/"+scheduledTestTarget, "u1", ""))
	if w.Code != http.StatusNoContent || mgr.cancelled != scheduledTestTarget {
		t.Fatalf("cancel %d %q", w.Code, mgr.cancelled)
	}
}

// Issue #1395: the extras in and out.
func TestScheduledExtrasOverHTTP(t *testing.T) {
	mgr := &fakeScheduledManager{}
	h := NewScheduledMessageHandler(scheduledWorkspace{}, mgr, scheduledLimiter{})
	w := serveScheduled(h, scheduledRequest(http.MethodPost, "/api/chat/channels/"+scheduledTestTarget+"/scheduled-messages", "u1",
		`{"body_text":"","send_at":"2026-12-24T12:00:00Z","priority":"urgent","parent_message_id":"p","referenced_message_id":"r",
		  "attachment_ids":["f"],"acknowledgement_required":true,"persistent_notifications":true}`))
	want := domain.ScheduledExtras{ParentMessageID: "p", ReferencedMessageID: "r", AttachmentIDs: []string{"f"},
		AcknowledgementRequired: true, PersistentNotifications: true}
	if w.Code != http.StatusCreated || !reflect.DeepEqual(mgr.scheduled.ScheduledExtras, want) {
		t.Fatalf("status %d, extras %+v", w.Code, mgr.scheduled.ScheduledExtras)
	}
	patch := "/api/chat/scheduled-messages/" + scheduledTestTarget
	w = serveScheduled(h, scheduledRequest(http.MethodPatch, patch, "u1",
		`{"body_text":"x","send_at":"2026-12-24T12:00:00Z","remove_reference":true,"remove_attachment_ids":["f"]}`))
	if w.Code != http.StatusOK || !mgr.updated.RemoveReference || len(mgr.updated.RemoveAttachmentIDs) != 1 {
		t.Fatalf("status %d, update %+v", w.Code, mgr.updated)
	}
	w = serveScheduled(h, scheduledRequest(http.MethodPatch, patch, "u1",
		`{"body_text":"x","send_at":"2026-12-24T12:00:00Z","attachment_ids":["f"]}`))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("an edit that adds a file: %d, want refused", w.Code)
	}
}

func TestScheduledListShowsWhatEachMessageCarries(t *testing.T) {
	h := NewScheduledMessageHandler(scheduledWorkspace{}, &fakeScheduledManager{}, scheduledLimiter{})
	w := serveScheduled(h, scheduledRequest(http.MethodGet, "/api/chat/dm/"+scheduledTestTarget+"/scheduled-messages", "u1", ""))
	for _, want := range []string{`"attachment_ids":["f1","gone"]`, `"filename":"foto.png"`, `"parent":{"available":false}`} {
		if !strings.Contains(w.Body.String(), want) {
			t.Errorf("list has no %s: %s", want, w.Body)
		}
	}
}
