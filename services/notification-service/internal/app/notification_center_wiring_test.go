package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/nicrepository/nchat/services/notification-service/internal/config"
	httpapi "github.com/nicrepository/nchat/services/notification-service/internal/http"
	"github.com/nicrepository/nchat/services/notification-service/internal/storage"
)

func TestNotificationCenterRoutesAreMountedWithADatabaseAndASecret(t *testing.T) {
	restorePushFactories(t)
	openDB = func(context.Context, string, int) (storage.Pool, error) { return fakePool{}, nil }

	app := New(pushConfig("postgres://user@127.0.0.1:1/nchat?sslmode=disable"))
	for _, route := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, httpapi.RouteNotificationSummary},
		{http.MethodGet, httpapi.RouteNotifications},
		{http.MethodPost, httpapi.RouteNotificationsReadAll},
	} {
		req := httptest.NewRequest(route.method, route.path, nil)
		req.Header.Set("Authorization", "Bearer invalid")
		res := httptest.NewRecorder()
		app.Handler.ServeHTTP(res, req)
		if res.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s status = %d, want 401", route.method, route.path, res.Code)
		}
	}
}

func TestNotificationCenterRoutesAnswer503WhenUnavailable(t *testing.T) {
	cases := map[string]func(*config.Config){
		"without a database":      func(c *config.Config) { c.DatabaseURL = "" },
		"without a usable secret": func(c *config.Config) { c.AuthJWTHMACSecret = "too-short" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			restorePushFactories(t)
			openDB = func(context.Context, string, int) (storage.Pool, error) { return fakePool{}, nil }
			cfg := pushConfig("postgres://user@127.0.0.1:1/nchat?sslmode=disable")
			mutate(&cfg)

			app := New(cfg)
			for _, target := range []string{
				httpapi.RouteNotificationSummary,
				httpapi.RouteNotifications,
			} {
				res := responseFor(app, target)
				if res.Code != http.StatusServiceUnavailable {
					t.Fatalf("%s status = %d, want 503", target, res.Code)
				}
			}
		})
	}
}
