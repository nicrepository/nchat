package httpapi_test

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func (p *meetingRouteProvider) GetMeeting(_ context.Context, scope storage.MeetingScope) (storage.MeetingView, error) {
	p.calls++
	p.scope = scope
	if p.err != nil {
		return storage.MeetingView{}, p.err
	}
	view := p.view
	view.Meeting, view.ParticipantCount = p.m, p.participantCount
	return view, nil
}

// A bare GET: no body, no content type, no preconditions — what the client's
// refetch sends.
func (e meetingRouteEnv) read(path string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Header.Set("Authorization", e.auth)
	return e.serve(r)
}

// Issue #1056: the authorized read a client converges through.
func TestMeetingReadReturnsTheCurrentRepresentation(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	env.provider.m.Version = 7
	env.provider.m.Status = domain.MeetingStatusCancelled
	env.provider.participantCount = 4

	w := env.read(meetingRoutePath)

	if w.Code != http.StatusOK || w.Header().Get("ETag") != `"7"` || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("get = %d %v %s", w.Code, w.Header(), w.Body.String())
	}
	var body struct {
		Data map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if string(body.Data["status"]) != `"cancelled"` || string(body.Data["version"]) != "7" ||
		string(body.Data["participant_count"]) != "4" {
		t.Fatalf("representation = %s", w.Body.String())
	}
	for _, internal := range []string{"room_key", "participants"} {
		if _, ok := body.Data[internal]; ok {
			t.Fatalf("read exposes %q", internal)
		}
	}
	want := storage.MeetingScope{WorkspaceID: testWorkspaceID, ActorID: testUserID, MeetingID: meetingRouteID}
	if env.provider.scope != want {
		t.Fatalf("scope = %+v, want the session's workspace and actor", env.provider.scope)
	}
}

// Issue #1058: the read says how the roster answered, who organizes the
// meeting and what this reader may do, so details never decide it themselves.
func TestMeetingReadCarriesWhatTheDetailsShow(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	env.provider.view = storage.MeetingView{
		RSVP:          storage.MeetingRSVPSummary{Accepted: 2, Tentative: 1, Declined: 3, Pending: 4},
		OrganizerName: "Ana Souza",
		Capabilities:  []domain.MeetingCapability{domain.MeetingCapabilityUpdate, domain.MeetingCapabilityCancel},
	}

	w := env.read(meetingRoutePath)

	var body struct {
		Data struct {
			RSVP          map[string]int `json:"rsvp_summary"`
			OrganizerName string         `json:"organizer_name"`
			Capabilities  []string       `json:"capabilities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("get = %d %s (%v)", w.Code, w.Body.String(), err)
	}
	want := map[string]int{"accepted": 2, "tentative": 1, "declined": 3, "pending": 4}
	if !maps.Equal(body.Data.RSVP, want) || body.Data.OrganizerName != "Ana Souza" ||
		!slices.Equal(body.Data.Capabilities, []string{"meeting:update", "meeting:cancel"}) {
		t.Fatalf("representation = %s", w.Body.String())
	}
}

// A reader who may do nothing is told so with an empty list, never null, so a
// client cannot mistake it for a server that does not send capabilities.
func TestMeetingReadSendsNoCapabilitiesAsAnEmptyList(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	w := env.read(meetingRoutePath)
	if !strings.Contains(w.Body.String(), `"capabilities":[]`) {
		t.Fatalf("representation = %s", w.Body.String())
	}
}

// Invisible, foreign and missing are one 404; a stale reader learns nothing
// about which.
func TestMeetingReadErrors(t *testing.T) {
	for _, c := range []struct {
		err    error
		status int
	}{
		{domain.ErrNotFound, http.StatusNotFound},
		{domain.ErrForbidden, http.StatusForbidden},
	} {
		env := newMeetingRouteEnv(t, allowAllSessionValidator{})
		env.provider.err = c.err
		if w := env.read(meetingRoutePath); w.Code != c.status || strings.Contains(w.Body.String(), "Planejamento") {
			t.Fatalf("%v = %d %s", c.err, w.Code, w.Body.String())
		}
	}
}

func TestMeetingReadRejectsInvalidIDBeforeReading(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	if w := env.read("/api/chat/meetings/not-a-uuid"); w.Code != http.StatusBadRequest || env.provider.calls != 0 {
		t.Fatalf("invalid id = %d, calls = %d", w.Code, env.provider.calls)
	}
}

func TestMeetingReadRequiresAuthentication(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	r := httptest.NewRequest(http.MethodGet, meetingRoutePath, nil)
	if w := env.serve(r); w.Code != http.StatusUnauthorized || env.provider.calls != 0 {
		t.Fatalf("anonymous read = %d", w.Code)
	}
}

// A refetch storm is bounded per user and answers 429 with Retry-After, which
// the client honours before trying again.
func TestMeetingReadIsRateLimited(t *testing.T) {
	env := newMeetingRouteEnv(t, allowAllSessionValidator{})
	env.limiter.counts = map[string]int{"meeting_read:" + testUserID: 120}
	w := env.read(meetingRoutePath)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "60" || env.provider.calls != 0 {
		t.Fatalf("over budget = %d %v", w.Code, w.Header())
	}
}
