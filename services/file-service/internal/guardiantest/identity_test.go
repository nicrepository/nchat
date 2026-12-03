package guardiantest

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestWaitReadyRetriesUntilAuthenticatedGuardianIsReady(t *testing.T) {
	identity, client := Pair(t)
	options, err := identity.Server()
	must(t, err)
	var requests atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/readyz" {
			t.Error("unexpected readiness path")
		}
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	server.TLS = options
	server.StartTLS()
	defer server.Close()
	ctx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	WaitReady(t, ctx, server.Listener.Addr().String(), client)
	if requests.Load() != 2 {
		t.Fatal("readiness returned before a successful authenticated response")
	}
}
