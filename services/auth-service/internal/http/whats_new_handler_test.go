package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/nicrepository/nchat/services/auth-service/internal/domain"
)

type stubWhatsNew struct {
	show   bool
	err    error
	userID string
	seq    int
}

func (s *stubWhatsNew) ClaimWhatsNew(_ context.Context, userID string, seq int) (bool, error) {
	s.userID, s.seq = userID, seq
	return s.show, s.err
}

func claimRequest(seq, userID string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/auth/me/whats-new/"+seq, nil)
	r.SetPathValue("seq", seq)
	if userID != "" {
		r = r.WithContext(context.WithValue(r.Context(), ctxKeyUserID, userID))
	}
	return r
}

func TestClaimMyWhatsNewAnswersShowOnlyAsTheServiceDecides(t *testing.T) {
	for _, show := range []bool{true, false} {
		svc := &stubWhatsNew{show: show}
		rec := httptest.NewRecorder()
		ClaimMyWhatsNew(svc).ServeHTTP(rec, claimRequest("7", "user-1"))

		if rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
		var body struct {
			Data whatsNewClaimJSON `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Data.Show != show {
			t.Fatalf("body %q (show want %v): %v", rec.Body.String(), show, err)
		}
		if svc.userID != "user-1" || svc.seq != 7 {
			t.Fatalf("claimed %q/%d, want the session's user and the path's edition", svc.userID, svc.seq)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("claim response must not be cached")
		}
	}
}

func TestClaimMyWhatsNewRefusals(t *testing.T) {
	cases := []struct {
		name   string
		seq    string
		userID string
		err    error
		want   int
	}{
		{"no session", "1", "", nil, http.StatusUnauthorized},
		{"not a number", "abc", "user-1", nil, http.StatusBadRequest},
		{"out of range", "0", "user-1", domain.ErrInvalidInput, http.StatusBadRequest},
		{"store failure", "1", "user-1", errors.New("db down"), http.StatusInternalServerError},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ClaimMyWhatsNew(&stubWhatsNew{err: tt.err}).ServeHTTP(rec, claimRequest(tt.seq, tt.userID))
			if rec.Code != tt.want {
				t.Fatalf("status %d, want %d", rec.Code, tt.want)
			}
		})
	}
}
