package httpapi_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// orderedSidebarProvider is a deployment with the capability of issue #1221.
type orderedSidebarProvider struct {
	readingSidebarProvider
	bySequence bool
}

func (s *orderedSidebarProvider) MessageSeqUnread() bool { return s.bySequence }

func TestSidebarHandler_PublishesTheMessageOrderAndItsReadPoint(t *testing.T) {
	const beyondFloat = int64(9007199254740993)
	point := &domain.ReadThrough{CreatedAt: time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)}
	for _, bySequence := range []bool{false, true} {
		svc := &orderedSidebarProvider{bySequence: bySequence}
		channel, dm := service.SidebarChannel{ReadThrough: point}, domain.DMConversationWithParticipantIDs{ReadThrough: point}
		if bySequence {
			seq, first := beyondFloat, beyondFloat+2
			point.Seq, channel.FirstUnreadSeq, dm.FirstUnreadSeq = &seq, &first, &first
		}
		svc.data = service.SidebarData{Channels: []service.SidebarChannel{channel}, DMs: []domain.DMConversationWithParticipantIDs{dm}}
		rr := httptest.NewRecorder()
		sidebarRouter(makeTestValidator(t), svc).ServeHTTP(rr, authGet(t))
		body := rr.Body.String()
		if want := `"message_seq_unread":` + map[bool]string{false: "false", true: "true"}[bySequence]; !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
		want := map[bool]int{false: 0, true: 2}[bySequence]
		if got := strings.Count(body, `"message_seq":"9007199254740993"`); got != want {
			t.Fatalf("read points by sequence = %d, want %d: %s", got, want, body)
		}
		if got := strings.Count(body, `"first_unread_seq":"9007199254740995"`); got != want {
			t.Fatalf("first unread sequences = %d, want %d: %s", got, want, body)
		}
	}
	// A service that cannot be asked is in the order it always was.
	rr := httptest.NewRecorder()
	sidebarRouter(makeTestValidator(t), &stubSidebarProvider{}).ServeHTTP(rr, authGet(t))
	if !strings.Contains(rr.Body.String(), `"message_seq_unread":false`) {
		t.Fatalf("body = %s", rr.Body)
	}
}

func TestSidebarHandler_MarkReadTakesTheDeclaredOrder(t *testing.T) {
	const position = `"last_read_message_id":"22222222-2222-4222-8222-222222222222","read_cursor":"message"`
	seq := int64(7)
	for body, want := range map[string]struct {
		status  int
		inOrder bool
	}{
		`{` + position + `}`:                              {http.StatusOK, false},
		`{` + position + `,"read_order":"message_seq"}`:   {http.StatusOK, true},
		`{` + position + `,"read_order":"created_at"}`:    {http.StatusBadRequest, false},
		`{` + position + `,"read_order":null}`:            {http.StatusBadRequest, false},
		`{"read_order":"message_seq","read_order":"x"}`:   {http.StatusBadRequest, false},
		`{` + position + `,"message_seq":"999999999999"}`: {http.StatusBadRequest, false}, // the client never names a sequence
	} {
		svc := &readingSidebarProvider{state: domain.ConversationReadState{UnreadCount: 1, FirstUnreadSeq: &seq,
			ReadThrough: &domain.ReadThrough{Seq: &seq}}}
		req := authSidebarPinRequest(t, http.MethodPost, "/api/chat/channels/11111111-1111-4111-8111-111111111111/read")
		req.Body = io.NopCloser(strings.NewReader(body))
		rr := httptest.NewRecorder()
		sidebarRouter(makeTestValidator(t), svc).ServeHTTP(rr, req)
		if rr.Code != want.status || svc.inOrder != want.inOrder {
			t.Fatalf("%s: status %d, in order %v; want %+v", body, rr.Code, svc.inOrder, want)
		}
		if want.status != http.StatusOK {
			if svc.args != nil {
				t.Fatalf("%s: a refused body reached the service", body)
			}
			continue
		}
		var answer struct {
			Data struct {
				First string `json:"first_unread_seq"`
			} `json:"data"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &answer); err != nil || answer.Data.First != "7" {
			t.Fatalf("answer %s: %v", rr.Body, err)
		}
	}
}
