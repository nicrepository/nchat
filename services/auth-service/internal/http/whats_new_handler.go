package httpapi

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/services/auth-service/internal/domain"
	"github.com/nicrepository/nchat/services/auth-service/internal/service"
)

type whatsNewClaimJSON struct {
	Show bool `json:"show"`
}

// ClaimMyWhatsNew handles POST /auth/me/whats-new/{seq} (issue #1362). The web
// app claims the newest What's New edition it carries before showing it; only
// the first claim of an edition by a person answers show=true, so the
// announcement appears once per person even with several devices open. The
// person is the session's, never a value from the path or a body.
func ClaimMyWhatsNew(svc service.WhatsNewClaimer) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if svc == nil {
			httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "whats new endpoint disabled")
			return
		}
		userID, ok := r.Context().Value(ctxKeyUserID).(string)
		if !ok || userID == "" {
			httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
			return
		}
		seq, err := strconv.Atoi(r.PathValue("seq"))
		if err != nil {
			httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid edition")
			return
		}
		show, err := svc.ClaimWhatsNew(r.Context(), userID, seq)
		if errors.Is(err, domain.ErrInvalidInput) {
			httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid edition")
			return
		}
		if err != nil {
			httputil.WriteError(w, http.StatusInternalServerError, httputil.ErrCodeInternal, "internal error")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		httputil.WriteJSON(w, http.StatusOK, whatsNewClaimJSON{Show: show})
	})
}
