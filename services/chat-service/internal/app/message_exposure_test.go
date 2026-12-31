package app

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/config"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const exposureTestID = "02000000-0000-4000-8000-000000000001"

// yesPool answers every single-row query with true and one id: a live session, a
// workspace, and an exposure that was allowed, current and new.
type yesPool struct{ storage.Pool }

func (yesPool) QueryRow(context.Context, string, ...any) pgx.Row { return yesRow{} }

type yesRow struct{}

func (yesRow) Scan(dest ...any) error {
	for _, d := range dest {
		switch v := d.(type) {
		case *bool:
			*v = true
		case *string:
			*v = exposureTestID
		}
	}
	return nil
}

// The recorder signals the hub after a commit, and the hub is built after the
// message handlers: wired too early, every new exposure was stored and then
// answered 500. Closed, the capability leaves no route (issue #1364, E3).
func TestNew_ExposureRoutesFollowTheCapabilityAndReachTheHub(t *testing.T) {
	stubOpenDB(t, func(context.Context, string, int, bool, *slog.Logger) (storage.Pool, error) { return yesPool{}, nil })
	secret := strings.Repeat("a", 32)
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": exposureTestID, "sid": exposureTestID, "iss": "nchat-auth", "aud": "nchat-api", "jti": "j",
		"iat": time.Now().Unix(), "nbf": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix(),
	}).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	for enabled, want := range map[bool]int{true: http.StatusNoContent, false: http.StatusNotFound} {
		a := newTestApp(t, config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5,
			DatabaseURL: "postgres://stubbed", DBConnectTimeoutSeconds: 1, AuthJWTHMACSecret: secret,
			AuthJWTIssuer: "nchat-auth", AuthJWTAudience: "nchat-api", MessageExposureEnabled: enabled})
		for _, segment := range []string{"channels", "dm"} {
			req := httptest.NewRequest(http.MethodPost, "/api/chat/"+segment+"/"+exposureTestID+"/exposures",
				strings.NewReader(`{"exposure_context":"c","message_ids":["`+exposureTestID+`"]}`))
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			a.Handler.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Errorf("enabled %v, %s: %d %s, want %d", enabled, segment, rec.Code, rec.Body, want)
			}
		}
	}
}
