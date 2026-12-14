package httpapi_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func (p *meetingRouteProvider) SetMeetingRSVP(_ context.Context, scope storage.MeetingScope, rsvp domain.MeetingRSVP) (domain.MeetingParticipant, error) {
	p.participantCalls++
	p.scope = scope
	p.rsvp = rsvp
	return domain.MeetingParticipant{MeetingID: scope.MeetingID, UserID: scope.ActorID, Role: domain.MeetingRoleAttendee, RSVP: rsvp}, p.err
}

const meetingRSVPPath = meetingRoutePath + "/rsvp"

// Issue #1059: PUT records the caller's own answer — the session names whose —
// with no version precondition, and answers with the participant as stored.
func TestMeetingRSVPRecordsTheCallersAnswer(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	r := env.request(http.MethodPut, meetingRSVPPath, `{"rsvp":"tentative"}`)
	r.Header.Del("If-Match")
	w := env.serve(r)

	var body struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("rsvp = %d %s (%v)", w.Code, w.Body.String(), err)
	}
	if body.Data["rsvp"] != "tentative" || body.Data["user_id"] != testUserID || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("rsvp = %s %v", w.Body.String(), w.Header())
	}
	want := storage.MeetingScope{WorkspaceID: testWorkspaceID, ActorID: testUserID, MeetingID: meetingRouteID}
	if env.provider.scope != want || env.provider.rsvp != domain.MeetingRSVPTentative {
		t.Fatalf("scope = %+v rsvp = %q", env.provider.scope, env.provider.rsvp)
	}
}

// Nothing but the answer: no other participant, no unknown field, no null.
func TestMeetingRSVPRefusesAnythingButAnAnswer(t *testing.T) {
	for _, body := range []string{`null`, `{`, `{"rsvp":"accepted","user_id":"` + meetingRouteID + `"}`, `{"answer":"accepted"}`} {
		env := newMeetingRouteEnv(t, allowAllSessionValidator{})
		if w := env.serve(env.request(http.MethodPut, meetingRSVPPath, body)); w.Code != http.StatusBadRequest || env.provider.participantCalls != 0 {
			t.Fatalf("%s = %d calls %d", body, w.Code, env.provider.participantCalls)
		}
	}
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	if w := env.serve(env.request(http.MethodPut, "/api/chat/meetings/bad/rsvp", `{"rsvp":"accepted"}`)); w.Code != http.StatusBadRequest || env.provider.participantCalls != 0 {
		t.Fatalf("invalid id = %d", w.Code)
	}
	r := env.request(http.MethodPut, meetingRSVPPath, `{"rsvp":"accepted"}`)
	r.Header.Del("Authorization")
	if w := env.serve(r); w.Code != http.StatusUnauthorized || env.provider.participantCalls != 0 {
		t.Fatalf("anonymous = %d", w.Code)
	}
}

// The domain's refusals keep their meaning and leak nothing.
func TestMeetingRSVPErrors(t *testing.T) {
	for _, tt := range []struct {
		err    error
		status int
	}{
		{domain.ErrNotFound, http.StatusNotFound},
		{domain.ErrForbidden, http.StatusForbidden},
		{domain.ErrInvalidInput, http.StatusBadRequest},
		{domain.ErrMeetingInvalidState, http.StatusConflict},
		{errors.New("private SQL detail"), http.StatusInternalServerError},
	} {
		env := newMeetingRouteEnv(t, allowAllSessionValidator{})
		env.provider.err = tt.err
		w := env.serve(env.request(http.MethodPut, meetingRSVPPath, `{"rsvp":"declined"}`))
		if w.Code != tt.status || strings.Contains(w.Body.String(), "SQL") {
			t.Fatalf("%v = %d %s", tt.err, w.Code, w.Body.String())
		}
	}
}

// The read carries the reader's own answer, and omits it off the roster.
func TestMeetingReadCarriesTheReadersOwnAnswer(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	env.provider.view.ViewerRSVP = domain.MeetingRSVPAccepted
	if w := env.read(meetingRoutePath); !strings.Contains(w.Body.String(), `"viewer_rsvp":"accepted"`) {
		t.Fatalf("read = %s", w.Body.String())
	}
	env = newMeetingRouteEnv(t, allowAllSessionValidator{})
	if w := env.read(meetingRoutePath); strings.Contains(w.Body.String(), "viewer_rsvp") {
		t.Fatalf("read off the roster = %s", w.Body.String())
	}
}

// Issue #1060: the read tells the reader when they may enter the meeting's
// call, and nothing when they may not.
func TestMeetingReadCarriesTheReadersJoinWindow(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	opens := time.Date(2026, 11, 3, 12, 45, 0, 0, time.UTC)
	env.provider.view.JoinWindow = &storage.MeetingJoinWindow{Opens: opens, Closes: opens.Add(105 * time.Minute)}
	w := env.read(meetingRoutePath)
	if body := w.Body.String(); !strings.Contains(body, `"join_opens_at":"2026-11-03T12:45:00Z"`) ||
		!strings.Contains(body, `"join_closes_at":"2026-11-03T14:30:00Z"`) {
		t.Fatalf("read = %s", body)
	}
	env = newMeetingRouteEnv(t, allowAllSessionValidator{})
	if w := env.read(meetingRoutePath); strings.Contains(w.Body.String(), "join_opens_at") {
		t.Fatalf("read without a window = %s", w.Body.String())
	}
}
