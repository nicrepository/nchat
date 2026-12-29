package app

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/urlsafety"
	"github.com/nicrepository/nchat/services/chat-service/internal/config"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
	"github.com/nicrepository/nchat/services/chat-service/internal/ws"
)

const shutdownTestTimeout = 500 * time.Millisecond

// newTestApp creates an App for testing and registers a t.Cleanup that calls
// Shutdown. Tests that explicitly test shutdown behaviour may call Shutdown
// themselves; subsequent cleanup calls are no-ops (idempotent via sync.Once).
func newTestApp(t *testing.T, cfg config.Config) *App {
	t.Helper()
	a, err := New(cfg)
	if err != nil {
		t.Fatalf("unexpected bootstrap error: %v", err)
	}
	t.Cleanup(func() { _ = a.Shutdown(context.Background()) })
	return a
}

// stubPool is a non-nil storage.Pool whose methods are never called during
// bootstrap wiring (constructors only store the pool).
type stubPool struct{ storage.Pool }

// stubOpenDB swaps the bootstrap DB opener for the duration of the test.
// Tests in this package must not use t.Parallel while a stub is installed.
func stubOpenDB(t *testing.T, fn func(context.Context, string, int, bool, *slog.Logger) (storage.Pool, error)) {
	t.Helper()
	previous := openDBWithRetry
	openDBWithRetry = fn
	t.Cleanup(func() { openDBWithRetry = previous })
}

func TestNewCreatesApp(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)
	if a == nil || a.Logger == nil || a.Handler == nil {
		t.Fatalf("expected initialized app, got %+v", a)
	}
	if a.Config != cfg {
		t.Fatalf("expected config %+v, got %+v", cfg, a.Config)
	}
}

// The database learns from the connection which unread predicate this process
// loaded, so the opener has to receive the configured one (issue #1221).
func TestNew_TellsTheDatabaseWhichUnreadPredicateItLoaded(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		var got []bool
		stubOpenDB(t, func(_ context.Context, _ string, _ int, sequenceUnread bool, _ *slog.Logger) (storage.Pool, error) {
			got = append(got, sequenceUnread)
			return nil, storage.ErrDBBootstrapFailed
		})
		_, err := New(config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5,
			DatabaseURL: "postgresql://db.invalid/nchat", DBConnectTimeoutSeconds: 1, MessageSeqUnreadEnabled: enabled})
		if !errors.Is(err, storage.ErrDBBootstrapFailed) || len(got) != 1 || got[0] != enabled {
			t.Fatalf("enabled %v: opened with %v (%v)", enabled, got, err)
		}
	}
}

// TestNew_UnavailableDB_FailsFast verifies that when DATABASE_URL is set but
// the DB stays unavailable through the whole bootstrap retry window, New
// refuses to build a degraded server and returns a sanitized error. The
// opener is stubbed: no network, no real sleeps.
func TestNew_UnavailableDB_FailsFast(t *testing.T) {
	const testDSN = "postgresql://nchat:sentinel-password@db.invalid:5432/nchat_test" //nolint:gosec
	attempts := 0
	stubOpenDB(t, func(context.Context, string, int, bool, *slog.Logger) (storage.Pool, error) {
		attempts++
		return nil, storage.ErrDBBootstrapFailed
	})
	cfg := config.Config{
		ServiceName:              "chat-service",
		Env:                      "test",
		Port:                     8082,
		ReadHeaderTimeoutSeconds: 5,
		DatabaseURL:              testDSN,
		DBConnectTimeoutSeconds:  1,
	}

	start := time.Now()
	a, err := New(cfg)

	if err == nil {
		t.Fatal("expected bootstrap error when the DB is unreachable")
	}
	if !errors.Is(err, storage.ErrDBBootstrapFailed) {
		t.Fatalf("expected sanitized ErrDBBootstrapFailed, got %v", err)
	}
	for _, fragment := range []string{"sentinel-password", "db.invalid", "5432", "nchat_test"} {
		if strings.Contains(err.Error(), fragment) {
			t.Fatalf("bootstrap error must not leak DSN details (%q): %v", fragment, err)
		}
	}
	if a != nil {
		t.Fatal("expected no app when DB bootstrap fails; a degraded server must not start")
	}
	if attempts != 1 {
		t.Fatalf("expected exactly one opener call, got %d", attempts)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("fail-fast path must not sleep for real; took %s", elapsed)
	}
}

// TestNewWithStubbedDB_ReadyzReportsReady covers the success path without a
// real database: with a stubbed pool, valid JWT config, and a fake Valkey
// server for the reaction limiter, the app boots and /readyz reports 200.
func TestNewWithStubbedDB_ReadyzReportsReady(t *testing.T) {
	stubOpenDB(t, func(context.Context, string, int, bool, *slog.Logger) (storage.Pool, error) {
		return stubPool{}, nil
	})
	cfg := config.Config{
		ServiceName:                    "chat-service",
		Env:                            "test",
		Port:                           8082,
		ReadHeaderTimeoutSeconds:       5,
		DatabaseURL:                    "postgres://stubbed",
		DBConnectTimeoutSeconds:        1,
		AuthJWTHMACSecret:              strings.Repeat("a", 32),
		AuthJWTIssuer:                  "nchat-auth",
		AuthJWTAudience:                "nchat-api",
		ValkeyURL:                      startFakeValkeyServer(t),
		ReactionRateLimitMaxActions:    5,
		ReactionRateLimitWindowSeconds: 60,
	}

	a := newTestApp(t, cfg)

	rec := httptest.NewRecorder()
	a.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected readyz 200 after successful bootstrap, got %d — %s", rec.Code, rec.Body.String())
	}
}

// TestApp_Shutdown_ClosesPoolOnce verifies that Shutdown closes the DB pool
// exactly once even when called repeatedly.
func TestApp_Shutdown_ClosesPoolOnce(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	closed := 0
	a.closeDB = func() { closed++ }

	if err := a.Shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	_ = a.Shutdown(context.Background())

	if closed != 1 {
		t.Fatalf("expected pool closed exactly once, got %d", closed)
	}
}

// TestApp_Shutdown_ConcurrentClosesPoolOnce hammers Shutdown from many
// goroutines: the pool must close exactly once (hub/presence/tracing order
// is covered by the sequential tests) and no call may panic. Run with -race.
func TestApp_Shutdown_ConcurrentClosesPoolOnce(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	closed := 0
	a.closeDB = func() { closed++ }

	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = a.Shutdown(context.Background())
		}()
	}
	wg.Wait()

	if closed != 1 {
		t.Fatalf("expected pool closed exactly once under concurrency, got %d", closed)
	}
}

// TestApp_Hub_HasPresence verifies that the app always creates a Hub and
// PresenceTracker, even without a database.
func TestApp_Hub_HasPresence(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	if a.hub == nil {
		t.Fatal("expected hub to be non-nil")
	}
	if a.presence == nil {
		t.Fatal("expected presence tracker to be non-nil")
	}
}

func TestWSHandlerConfig_MapsWebSocketResourceControls(t *testing.T) {
	cfg := config.Config{
		WSMaxConnectionsPerUser:    7,
		WSInboundMessagesPerMinute: 120,
		WSInboundBurst:             20,
		WSMaxInvalidMessages:       3,
	}

	got := wsHandlerConfig(cfg, nil, nil)
	want := ws.HandlerConfig{
		MaxConnectionsPerUser:    7,
		InboundMessagesPerMinute: 120,
		InboundBurst:             20,
		MaxInvalidMessages:       3,
	}
	if got.MaxConnectionsPerUser != want.MaxConnectionsPerUser ||
		got.InboundMessagesPerMinute != want.InboundMessagesPerMinute ||
		got.InboundBurst != want.InboundBurst ||
		got.MaxInvalidMessages != want.MaxInvalidMessages {
		t.Fatalf("expected websocket handler config %+v, got %+v", want, got)
	}
	// Without a session store there is nothing to re-check against, and the
	// socket must not be handed a non-nil interface holding a nil store.
	if got.Sessions != nil {
		t.Fatalf("expected no session authority when none is configured, got %+v", got.Sessions)
	}
	// The session ID always comes from the request context the auth middleware
	// wrote, never from the client.
	if got.SessionIDFromContext == nil {
		t.Fatal("expected the handler to read the session ID from the request context")
	}
}

// A configured session store reaches the socket, which is what makes a revoked
// session able to close a connection that is already open.
func TestWSHandlerConfig_PassesTheSessionAuthorityToTheSocket(t *testing.T) {
	sessions := stubSessionValidator{}

	got := wsHandlerConfig(config.Config{}, sessions, nil)

	if got.Sessions == nil {
		t.Fatal("expected the configured session validator to reach the WebSocket handler")
	}
}

type stubSessionValidator struct{}

func (stubSessionValidator) ValidateActiveSession(context.Context, string, string) error {
	return nil
}

// TestApp_Shutdown_Idempotent verifies that Shutdown can be called multiple
// times without panicking or deadlocking, and that hub and presence goroutines
// exit cleanly.
func TestApp_Shutdown_Idempotent(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = a.Shutdown(context.Background())
		_ = a.Shutdown(context.Background()) // second call must be a no-op
	}()

	select {
	case <-done:
	case <-time.After(shutdownTestTimeout):
		t.Fatalf("Shutdown deadlocked or did not complete within %s", shutdownTestTimeout)
	}
}

// TestApp_Shutdown_PresenceStops verifies that after Shutdown the presence
// tracker's background goroutine has exited (no goroutine leak).
func TestApp_Shutdown_PresenceStops(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = a.Shutdown(context.Background())
	}()

	select {
	case <-done:
	case <-time.After(shutdownTestTimeout):
		t.Fatalf("Shutdown did not complete within %s; possible goroutine leak", shutdownTestTimeout)
	}
}

// startFakeValkeyServer starts a minimal in-process RESP server that answers
// just enough of the handshake (HELLO / CLIENT) for a real valkey-go client
// to connect successfully. It returns a "valkey://host:port" URL. No data
// commands are needed since these tests only exercise cache wiring, not
// Get/Set behavior (covered separately in storage/mention_label_cache_test.go).
func startFakeValkeyServer(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go serveFakeValkeyConn(conn)
		}
	}()
	// protocol=2 and client_cache=0 select the RESP2, no-client-side-caching
	// mode our minimal fake server implements (RESP3 push invalidation is
	// out of scope for this handshake-only test).
	return "valkey://" + ln.Addr().String() + "?protocol=2&client_cache=0"
}

func serveFakeValkeyConn(conn net.Conn) {
	defer func() { _ = conn.Close() }()
	reader := bufio.NewReader(conn)
	for {
		command, err := readRESPCommand(reader)
		if err != nil {
			return
		}
		switch strings.ToUpper(command[0]) {
		case "HELLO":
			_, _ = io.WriteString(conn, "*2\r\n+proto\r\n:2\r\n")
		default:
			_, _ = io.WriteString(conn, "+OK\r\n")
		}
	}
}

func readRESPCommand(reader *bufio.Reader) ([]string, error) {
	header, err := reader.ReadString('\n')
	if err != nil {
		return nil, err
	}
	count, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(header, "*")))
	if err != nil {
		return nil, err
	}
	command := make([]string, count)
	for i := range count {
		lengthLine, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		length, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(lengthLine, "$")))
		if err != nil {
			return nil, err
		}
		value := make([]byte, length+2)
		if _, err := io.ReadFull(reader, value); err != nil {
			return nil, err
		}
		command[i] = string(value[:length])
	}
	return command, nil
}

// TestWireMentionLabelCache_Disabled verifies that an empty Valkey URL leaves
// the cache disabled without contacting anything.
func TestWireMentionLabelCache_Disabled(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	messageSvc := service.NewMessageService(nil, nil, nil)

	cache := wireMentionLabelCache("", 45, messageSvc, logger)
	if cache != nil {
		t.Fatalf("expected nil cache for empty Valkey URL, got %+v", cache)
	}
}

// TestWireMentionLabelCache_InvalidURL_Disables covers the cacheErr != nil
// branch: an unparsable Valkey URL disables the cache and does not panic or
// interrupt the service, matching the documented graceful-degradation
// behavior.
func TestWireMentionLabelCache_InvalidURL_Disables(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	messageSvc := service.NewMessageService(nil, nil, nil)

	cache := wireMentionLabelCache("not-a-valid-url", 45, messageSvc, logger)
	if cache != nil {
		t.Fatalf("expected nil cache for invalid Valkey URL, got %+v", cache)
	}
}

// TestWireMentionLabelCache_Success covers the cacheErr == nil branch: a
// reachable Valkey server results in a non-nil cache wired onto messageSvc.
func TestWireMentionLabelCache_Success(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	messageSvc := service.NewMessageService(nil, nil, nil)
	valkeyURL := startFakeValkeyServer(t)

	cache := wireMentionLabelCache(valkeyURL, 45, messageSvc, logger)
	if cache == nil {
		t.Fatal("expected non-nil cache for reachable Valkey server")
	}
	t.Cleanup(cache.Close)
}

// TestApp_Shutdown_ClosesMentionCache verifies that Shutdown closes a
// non-nil mention label cache exactly once, even across repeated calls.
func TestApp_Shutdown_ClosesMentionCache(t *testing.T) {
	cfg := config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5}
	a := newTestApp(t, cfg)

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	messageSvc := service.NewMessageService(nil, nil, nil)
	valkeyURL := startFakeValkeyServer(t)
	a.mentionCache = wireMentionLabelCache(valkeyURL, 45, messageSvc, logger)
	if a.mentionCache == nil {
		t.Fatal("expected non-nil mention cache before Shutdown")
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = a.Shutdown(context.Background())
		_ = a.Shutdown(context.Background()) // idempotent
	}()

	select {
	case <-done:
	case <-time.After(shutdownTestTimeout):
		t.Fatal("Shutdown with mention cache deadlocked or did not complete in time")
	}
}

func TestNewInvalidValkeyBroadcastConfigGracefullyDegrades(t *testing.T) {
	a := newTestApp(t, config.Config{
		ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5,
		ValkeyURL: "invalid", ValkeyWSBroadcastEnabled: true,
	})
	if a.hub == nil {
		t.Fatal("expected in-process hub when Valkey broadcast config is invalid")
	}
}

func TestAppShutdownClosesReactionLimiter(t *testing.T) {
	a := newTestApp(t, config.Config{ServiceName: "chat-service", Env: "test", Port: 8082, ReadHeaderTimeoutSeconds: 5})
	limiter, err := ws.NewValkeyReactionLimiter(startFakeValkeyServer(t), 60, 60)
	if err != nil {
		t.Fatalf("new reaction limiter: %v", err)
	}
	a.reactionLimiter = limiter
	if err := a.Shutdown(t.Context()); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
}

type workspaceResolverStore struct {
	workspace domain.Workspace
	err       error
}

func (s workspaceResolverStore) GetDefaultWorkspace(context.Context) (domain.Workspace, error) {
	return s.workspace, s.err
}

func TestAppWSWorkspaceResolver(t *testing.T) {
	resolver := appWSWorkspaceResolver{store: workspaceResolverStore{workspace: domain.Workspace{ID: "workspace-1"}}}
	if id, err := resolver.GetDefaultWorkspaceID(t.Context()); err != nil || id != "workspace-1" {
		t.Fatalf("id=%q err=%v", id, err)
	}

	want := errors.New("lookup failed")
	resolver.store = workspaceResolverStore{err: want}
	if _, err := resolver.GetDefaultWorkspaceID(t.Context()); !errors.Is(err, want) {
		t.Fatalf("expected %v, got %v", want, err)
	}
}

// ResolveWorkspaceID and GetDefaultWorkspaceID must stay the same answer: the
// WebSocket session bind uses one and the anti-spam guard the other, and two
// lookups that could disagree would let a session bind to one workspace while
// its sends were counted against another.
func TestAppWSWorkspaceResolverResolvesTheSameWorkspaceAsTheDefaultLookup(t *testing.T) {
	resolver := appWSWorkspaceResolver{store: workspaceResolverStore{workspace: domain.Workspace{ID: "workspace-1"}}}

	resolved, err := resolver.ResolveWorkspaceID(t.Context())
	if err != nil {
		t.Fatalf("ResolveWorkspaceID: %v", err)
	}
	canonical, err := resolver.GetDefaultWorkspaceID(t.Context())
	if err != nil {
		t.Fatalf("GetDefaultWorkspaceID: %v", err)
	}
	if resolved != canonical || resolved != "workspace-1" {
		t.Fatalf("ResolveWorkspaceID = %q, GetDefaultWorkspaceID = %q", resolved, canonical)
	}
}

// presenceReporter is what the channel- and group-details panels read presence
// through (issues #435, #441, #398). A tracker that was never wired must answer
// "nobody online" rather than panic — the panel then shows an empty preview,
// which is the honest outcome, and never a member whose presence is invented.
func TestPresenceReporterAnswersNobodyWithoutATracker(t *testing.T) {
	if online := (presenceReporter{}).OnlineUserIDs("workspace-1"); len(online) != 0 {
		t.Fatalf("an unwired tracker reported %v online", online)
	}
}

func TestPresenceReporterReportsTheTrackersOnlineUsers(t *testing.T) {
	tracker := ws.NewPresenceTracker(time.Minute)
	t.Cleanup(tracker.Stop)
	tracker.Connect("workspace-1", "user-1", "client-1")
	// Another workspace's session must not appear in this one's answer.
	tracker.Connect("workspace-2", "user-2", "client-2")

	online := presenceReporter{tracker: tracker}.OnlineUserIDs("workspace-1")

	if len(online) != 1 || online[0] != "user-1" {
		t.Fatalf("online = %v, want only user-1", online)
	}
}

func TestDomainMessageToWSPayloadMapsRemovalTimestamps(t *testing.T) {
	now := time.Now().UTC()
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1", SenderID: "user-1",
		BodyText: "hello", EditedAt: now, DeletedAt: now,
	})
	if got.ID != "message-1" || got.WorkspaceID != "workspace-1" || got.ChannelID != "channel-1" || got.SenderID != "user-1" || got.BodyText != "" {
		t.Fatalf("unexpected payload: %+v", got)
	}
	if !got.IsRemoved || got.EditedAt == nil || got.DeletedAt == nil {
		t.Fatalf("removal timestamps not mapped: %+v", got)
	}

	got = domainMessageToWSPayload(domain.Message{
		ID: "message-2", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		Status: domain.MessageStatusDeleted,
	})
	if !got.IsRemoved || got.DeletedAt != nil {
		t.Fatalf("deleted status without timestamp must still map as removed: %+v", got)
	}
}

// TestDomainMessageToWSPayloadCarriesSenderAvatarURL guards the issue #495
// fix: message.created must carry the same sender avatar the HTTP history
// endpoint does, so a subscriber's timeline and a fresh page load never
// disagree about whether a sender has one.
func TestDomainMessageToWSPayloadCarriesSenderAvatarURL(t *testing.T) {
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		SenderID: "user-1", SenderAvatarURL: "/avatars/user-1.png",
	})
	if got.SenderAvatarURL != "/avatars/user-1.png" {
		t.Fatalf("sender avatar url not mapped: %+v", got)
	}

	withoutAvatar := domainMessageToWSPayload(domain.Message{ID: "message-2", SenderID: "user-2"})
	if withoutAvatar.SenderAvatarURL != "" {
		t.Fatalf("sender without an avatar must not get one invented: %+v", withoutAvatar)
	}
}

func TestDomainMessageToWSUpdatedPayloadWithholdsDeletedBody(t *testing.T) {
	now := time.Now().UTC()
	got := domainMessageToWSUpdatedPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		BodyText: "deleted secret", BodyFormat: domain.MessageBodyFormatV3,
		Status: domain.MessageStatusDeleted, DeletedAt: now, UpdatedAt: now,
	})
	if got.Body != "" || !got.IsRemoved || got.Status != "deleted" || got.DeletedAt == nil || !got.UpdatedAt.Equal(now) {
		t.Fatalf("deleted update was not sanitized: %+v", got)
	}
}

func TestDomainMessageToWSUpdatedPayloadCarriesLinkSafetyState(t *testing.T) {
	got := domainMessageToWSUpdatedPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		BodyText: "https://example.test", BodyFormat: domain.MessageBodyFormatV3,
		Status: domain.MessageStatusActive, LinkSafety: domain.MessageLinkSafetyInconclusive,
	})
	if got.LinkSafetyState != "inconclusive" {
		t.Fatalf("link safety state = %q, want inconclusive", got.LinkSafetyState)
	}
}

func TestDomainMessageToWSPayloadMapsDeletedQuotePlaceholder(t *testing.T) {
	now := time.Now().UTC()
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1", SenderID: "user-1",
		Quoted: &domain.QuotedMessage{
			ID: "parent-1", AuthorID: "user-2", BodyText: "quoted secret",
			BodyFormat: domain.MessageBodyFormatV1, Status: domain.MessageStatusDeleted,
			DeletedAt: now, CreatedAt: now.Add(-time.Hour),
		},
	})
	if got.Quoted == nil || got.Quoted.ID != "parent-1" || got.Quoted.AuthorID != "user-2" {
		t.Fatalf("quoted payload not mapped: %+v", got.Quoted)
	}
	if !got.Quoted.IsRemoved || got.Quoted.DeletedAt == nil || got.Quoted.Body != "" {
		t.Fatalf("deleted quoted body must be withheld: %+v", got.Quoted)
	}
}

// Issue #1099: realtime carries the same quoted-author projection as HTTP,
// including the "" that says the author no longer exists.
func TestDomainMessageToWSPayloadCarriesQuoteAuthorDisplayName(t *testing.T) {
	quote := &domain.QuotedMessage{
		ID: "parent-1", AuthorID: "user-2", BodyText: "Salve", AuthorDisplayName: "Ana Souza",
		BodyFormat: domain.MessageBodyFormatV1, Status: domain.MessageStatusActive, CreatedAt: time.Now().UTC(),
	}
	got := domainMessageToWSPayload(domain.Message{ID: "message-1", Quoted: quote})
	if got.Quoted == nil || got.Quoted.AuthorDisplayName != "Ana Souza" {
		t.Fatalf("quoted author name not carried: %+v", got.Quoted)
	}
	quote.AuthorDisplayName = ""
	encoded, err := json.Marshal(domainQuoteToWSPayload(quote))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"author_display_name":""`) {
		t.Fatalf("an unknown author must be sent as \"\", got %s", encoded)
	}
}

func TestDomainMessageToWSPayloadCarriesMaliciousQuoteState(t *testing.T) {
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		Quoted: &domain.QuotedMessage{
			ID: "parent-1", AuthorID: "user-2", BodyText: "",
			BodyFormat: domain.MessageBodyFormatV2, Status: domain.MessageStatusActive,
			LinkSafety: domain.MessageLinkSafetyMalicious, CreatedAt: time.Now().UTC(),
		},
	})
	if got.Quoted == nil || got.Quoted.LinkSafetyState != "malicious" || got.Quoted.Body != "" {
		t.Fatalf("malicious quoted payload = %+v", got.Quoted)
	}
}

func TestDomainMessageToWSPayloadMarksForwardedWithoutSourceMetadata(t *testing.T) {
	payload := domainMessageToWSPayload(domain.Message{
		ID: "forwarded", WorkspaceID: "workspace-1", ChannelID: "destination",
		ForwardedFromMessageID: "private-source-message",
	})
	if !payload.IsForwarded {
		t.Fatal("forwarded payload must carry is_forwarded")
	}
}

func TestDomainMessageToWSPayloadMarksOrdinaryMessageNotForwarded(t *testing.T) {
	payload := domainMessageToWSPayload(domain.Message{ID: "ordinary"})
	if payload.IsForwarded {
		t.Fatal("ordinary payload must carry is_forwarded=false")
	}
}

func TestHubBroadcasterPublishesCreatedMessage(t *testing.T) {
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), ws.NopBus{}, "test-broadcaster")
	t.Cleanup(hub.Shutdown)
	broadcaster := hubBroadcaster{hub: hub}

	broadcaster.PublishMessageCreated(t.Context(), "workspace-1", string(ws.TargetTypeChannel), "channel-1", domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1", SenderID: "user-1",
	})
}

type captureBroadcastBus struct{ published chan ws.Event }

func (b *captureBroadcastBus) Publish(_ context.Context, event ws.Event) error {
	b.published <- event
	return nil
}

func (*captureBroadcastBus) Subscribe(context.Context, func(ws.Event)) error { return nil }
func (*captureBroadcastBus) Close()                                          {}

func TestHubBroadcasterPublishesUpdatedMessage(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 1)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-updated-broadcaster")
	t.Cleanup(hub.Shutdown)
	editedAt := time.Date(2026, 7, 13, 12, 0, 0, 0, time.UTC)

	(&hubBroadcaster{hub: hub}).PublishMessageUpdated(t.Context(), "workspace-1", string(ws.TargetTypeChannel), "channel-1", domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		BodyText: "edited", BodyFormat: domain.MessageBodyFormatV3, EditedAt: editedAt, EditCount: 2,
	})

	select {
	case event := <-bus.published:
		if event.Type != ws.EventTypeMessageUpdated || event.WorkspaceID != "workspace-1" || event.TargetType != ws.TargetTypeChannel || event.TargetID != "channel-1" || event.MessageID != "message-1" {
			t.Fatalf("unexpected published event route: %+v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("message.updated was not published")
	}
}

func TestHubBroadcasterPublishesLinkSafetyEvents(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 2)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-link-safety-broadcaster")
	t.Cleanup(hub.Shutdown)
	broadcaster := &hubBroadcaster{hub: hub}
	updatedAt := time.Date(2026, 8, 19, 12, 0, 0, 0, time.UTC)

	broadcaster.PublishMessageLinkSafetyChanged(
		t.Context(), "workspace-1", "channel", "channel-1", "message-1", "safe", updatedAt,
	)
	broadcaster.PublishMessageBlocked(
		t.Context(), "workspace-1", "author-1", "message-2", ws.MessageBlockedReasonMaliciousLink,
	)

	events := publishedEvents(t, bus, 2)
	if events[0].TargetType != ws.TargetTypeChannel || events[0].LinkSafety == nil ||
		events[0].LinkSafety.State != "safe" || !events[0].LinkSafety.UpdatedAt.Equal(updatedAt) {
		t.Fatalf("unexpected link-safety correction: %+v", events[0])
	}
	if events[1].Type != ws.EventTypeMessageBlocked || events[1].RecipientUserID != "author-1" ||
		events[1].Reason != ws.MessageBlockedReasonMaliciousLink {
		t.Fatalf("unexpected blocked event: %+v", events[1])
	}
}

func TestHubBroadcasterPublishesPinUpdated(t *testing.T) {
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), ws.NopBus{}, "test-pin-broadcaster")
	t.Cleanup(hub.Shutdown)
	broadcaster := hubBroadcaster{hub: hub}

	broadcaster.PublishPinUpdated(t.Context(), "workspace-1", string(ws.TargetTypeDM), "dm-1", "message-1", "user-1", true)
}

// ── Add-members broadcasters (issue #398) ───────────────────────────────────
//
// These cover the adapter only: it is the seam where the HTTP layer's plain
// strings become ws types, and getting that translation wrong would route a
// correct event to the wrong room. Delivery, authorization and canonicalization
// belong to internal/ws and are not re-tested here — the bus is read purely as
// the observable proof that the adapter handed the right envelope over.

// publishedEvents drains up to want events, failing rather than hanging when the
// adapter publishes fewer than expected.
func publishedEvents(t *testing.T, bus *captureBroadcastBus, want int) []ws.Event {
	t.Helper()
	events := make([]ws.Event, 0, want)
	for range want {
		select {
		case event := <-bus.published:
			events = append(events, event)
		case <-time.After(time.Second):
			t.Fatalf("published %d event(s), want %d", len(events), want)
		}
	}
	return events
}

func TestHubBroadcasterPublishesMembersAdded(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 1)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-members-broadcaster")
	t.Cleanup(hub.Shutdown)

	// "dm" as a plain string, exactly as the HTTP layer passes it: the adapter
	// exists so that layer keeps no ws import.
	(&hubBroadcaster{hub: hub}).PublishMembersAdded(
		t.Context(), "workspace-1", "dm", "dm-1", "actor-1", 2, 7,
	)

	event := publishedEvents(t, bus, 1)[0]
	if event.Type != ws.EventTypeMembersAdded {
		t.Fatalf("Type = %q, want %q", event.Type, ws.EventTypeMembersAdded)
	}
	if event.WorkspaceID != "workspace-1" {
		t.Fatalf("WorkspaceID = %q, want workspace-1", event.WorkspaceID)
	}
	// The string became the typed target, and the ID travelled untouched.
	if event.TargetType != ws.TargetTypeDM || event.TargetID != "dm-1" {
		t.Fatalf("target = %s/%s, want dm/dm-1", event.TargetType, event.TargetID)
	}
	if event.Members == nil {
		t.Fatal("members payload was dropped by the adapter")
	}
	if event.Members.ActorUserID != "actor-1" ||
		event.Members.AddedCount != 2 || event.Members.MemberCount != 7 {
		t.Fatalf("members payload = %+v", event.Members)
	}
	// It is target-scoped: a recipient is what makes delivery bypass
	// subscriptions, and this event must never carry one.
	if event.RecipientUserID != "" {
		t.Fatalf("RecipientUserID = %q, want empty", event.RecipientUserID)
	}
}

// The event says how many people were added, never who. The adapter takes no
// member IDs at all, and this is the assertion that keeps it that way.
func TestHubBroadcasterMembersAddedCarriesNoMemberIdentities(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 1)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-members-pii")
	t.Cleanup(hub.Shutdown)

	(&hubBroadcaster{hub: hub}).PublishMembersAdded(
		t.Context(), "workspace-1", "channel", "channel-1", "actor-1", 3, 9,
	)

	encoded, err := json.Marshal(publishedEvents(t, bus, 1)[0])
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, leak := range []string{
		"added_user_ids", "user_ids", "participants", "display_name", "email", "body_text",
	} {
		if strings.Contains(string(encoded), leak) {
			t.Fatalf("members.added carried %q: %s", leak, encoded)
		}
	}
}

func TestHubBroadcasterPublishesConversationAvailablePerRecipient(t *testing.T) {
	// One event per recipient, so the buffer must hold both or the adapter would
	// block on the second.
	bus := &captureBroadcastBus{published: make(chan ws.Event, 2)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-available-broadcaster")
	t.Cleanup(hub.Shutdown)

	(&hubBroadcaster{hub: hub}).PublishConversationAvailable(
		t.Context(), "workspace-1", "channel", "channel-1", []string{"added-1", "added-2"},
	)

	recipients := map[string]int{}
	for _, event := range publishedEvents(t, bus, 2) {
		if event.Type != ws.EventTypeConversationAvailable {
			t.Fatalf("Type = %q, want %q", event.Type, ws.EventTypeConversationAvailable)
		}
		if event.WorkspaceID != "workspace-1" {
			t.Fatalf("WorkspaceID = %q, want workspace-1", event.WorkspaceID)
		}
		if event.TargetType != ws.TargetTypeChannel || event.TargetID != "channel-1" {
			t.Fatalf("target = %s/%s, want channel/channel-1", event.TargetType, event.TargetID)
		}
		recipients[event.RecipientUserID]++
	}
	// Each addressee named exactly once, and nobody else: one event per
	// recipient is what stops a recipient from learning who else was added.
	if len(recipients) != 2 || recipients["added-1"] != 1 || recipients["added-2"] != 1 {
		t.Fatalf("recipients = %v, want one event each for added-1 and added-2", recipients)
	}
}

// A committed add that inserted nobody has no one to address, so the adapter
// must publish nothing rather than an event with an empty recipient.
func TestHubBroadcasterConversationAvailableWithNoRecipientsPublishesNothing(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 1)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-available-empty")
	t.Cleanup(hub.Shutdown)

	broadcaster := &hubBroadcaster{hub: hub}
	broadcaster.PublishConversationAvailable(t.Context(), "workspace-1", "dm", "dm-1", nil)
	broadcaster.PublishConversationAvailable(t.Context(), "workspace-1", "dm", "dm-1", []string{})

	select {
	case event := <-bus.published:
		t.Fatalf("published %+v for an add that named nobody", event)
	case <-time.After(50 * time.Millisecond):
	}
}

// Both adapters are wired in deployments with no distributed bus configured
// (NopBus). The defined behaviour there is local delivery only: the call
// completes normally and publishes nowhere.
func TestHubBroadcasterAddMembersSignalsSurviveAMissingBus(t *testing.T) {
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), ws.NopBus{}, "test-members-nopbus")
	t.Cleanup(hub.Shutdown)
	broadcaster := &hubBroadcaster{hub: hub}

	broadcaster.PublishMembersAdded(t.Context(), "workspace-1", "channel", "channel-1", "actor-1", 1, 4)
	broadcaster.PublishConversationAvailable(
		t.Context(), "workspace-1", "channel", "channel-1", []string{"added-1"},
	)
}

type reactionStoreStub struct {
	result storage.ToggleReactionResult
	err    error
	input  storage.ToggleReactionInput
}

func (s *reactionStoreStub) ToggleReaction(_ context.Context, input storage.ToggleReactionInput) (storage.ToggleReactionResult, error) {
	s.input = input
	return s.result, s.err
}

func TestReactionHandlerAdapterMapsChannelAndDMUpdates(t *testing.T) {
	for _, tt := range []struct {
		name       string
		result     storage.ToggleReactionResult
		targetType ws.TargetType
		targetID   string
	}{
		{name: "channel", result: storage.ToggleReactionResult{MessageID: "message-1", ChannelID: "channel-1", Added: true}, targetType: ws.TargetTypeChannel, targetID: "channel-1"},
		{name: "dm", result: storage.ToggleReactionResult{MessageID: "message-1", DMID: "dm-1", Added: false}, targetType: ws.TargetTypeDM, targetID: "dm-1"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			store := &reactionStoreStub{result: tt.result}
			store.result.Reactions = []domain.MessageReaction{{
				Emoji: "👍", Count: 2,
				Users: []domain.ReactionUser{{UserID: "user-1", DisplayName: "Álvaro Neto"}},
			}}
			adapter := reactionHandlerAdapter{service: service.NewReactionService(store)}

			got, err := adapter.ToggleReaction(t.Context(), "workspace-1", "user-1", "message-1", "👍")
			if err != nil {
				t.Fatalf("ToggleReaction: %v", err)
			}
			if got.MessageID != "message-1" || got.TargetType != tt.targetType || got.TargetID != tt.targetID || got.Added != tt.result.Added {
				t.Fatalf("unexpected update: %+v", got)
			}
			if len(got.Reactions) != 1 || got.Reactions[0].Emoji != "👍" || got.Reactions[0].Count != 2 {
				t.Fatalf("unexpected reactions: %+v", got.Reactions)
			}
			// The tooltip's names travel with the event, so no subscriber has to
			// ask who reacted (issue #496).
			users := got.Reactions[0].Users
			if len(users) != 1 || users[0].DisplayName != "Álvaro Neto" || users[0].UserID != "user-1" {
				t.Fatalf("unexpected reaction authors: %+v", users)
			}
			if store.input.WorkspaceID != "workspace-1" || store.input.UserID != "user-1" {
				t.Fatalf("server identity not forwarded: %+v", store.input)
			}
		})
	}
}

func TestReactionHandlerAdapterPropagatesServiceError(t *testing.T) {
	want := errors.New("store failed")
	adapter := reactionHandlerAdapter{service: service.NewReactionService(&reactionStoreStub{err: want})}

	_, err := adapter.ToggleReaction(t.Context(), "workspace-1", "user-1", "message-1", "👍")
	if !errors.Is(err, want) {
		t.Fatalf("expected %v, got %v", want, err)
	}
}

// RF-32: a subscriber must be able to render a message that carries a file
// without a follow-up GET, and a removed one must describe nothing.
func TestDomainMessageToWSPayloadCarriesAttachmentMetadata(t *testing.T) {
	attachment := domain.MessageAttachment{
		ID: "attachment-1", Filename: "relatorio.pdf", ContentType: "application/pdf",
		SizeBytes: 2048, Status: "pending_scan", PreviewStatus: "pending",
	}
	payload := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		SenderID: "user-1", Attachments: []domain.MessageAttachment{attachment},
	})
	if len(payload.Attachments) != 1 {
		t.Fatalf("attachment payload not mapped: %+v", payload.Attachments)
	}
	got := payload.Attachments[0]
	if got.ID != attachment.ID || got.Filename != attachment.Filename ||
		got.ContentType != attachment.ContentType || got.Size != attachment.SizeBytes ||
		got.Status != attachment.Status || got.PreviewStatus != attachment.PreviewStatus {
		t.Fatalf("attachment payload mismatch: %+v", got)
	}
}

// The WebSocket payload carries the same RF-670 voice fields as the HTTP one
// (issue #670), so a client never needs a follow-up GET to tell a voice
// message from an ordinary attachment delivered over the socket.
func TestDomainMessageToWSPayloadCarriesVoiceMessageFields(t *testing.T) {
	attachment := domain.MessageAttachment{
		ID: "attachment-1", Filename: "voice-message.ogg", ContentType: "audio/ogg",
		SizeBytes: 4096, Status: "clean", PreviewStatus: "unsupported",
		AudioKind: "voice", DurationMs: 4200,
	}
	payload := domainMessageToWSPayload(domain.Message{
		ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
		SenderID: "user-1", Attachments: []domain.MessageAttachment{attachment},
	})
	if len(payload.Attachments) != 1 {
		t.Fatalf("attachment payload not mapped: %+v", payload.Attachments)
	}
	got := payload.Attachments[0]
	if got.AudioKind != "voice" || got.DurationMs != 4200 {
		t.Fatalf("voice fields not carried through: %+v", got)
	}
}

func TestDomainMessageToWSPayloadWithholdsAttachmentsOnRemovedMessage(t *testing.T) {
	payload := domainMessageToWSPayload(domain.Message{
		ID: "message-1", Status: domain.MessageStatusDeleted, DeletedAt: time.Now().UTC(),
		Attachments: []domain.MessageAttachment{{ID: "attachment-1", Filename: "secret.pdf"}},
	})
	if payload.Attachments != nil {
		t.Fatalf("removed message must not describe its attachments: %+v", payload.Attachments)
	}
}

// TestNewRefusesInvalidLinkSafetyFlag verifies that a Safe Browsing flag that
// could not be parsed stops the bootstrap instead of silently disabling the
// control (RF-21). Config.Validate runs before anything is built, so no
// database, tracing or handler wiring is involved.
func TestNewRefusesInvalidLinkSafetyFlag(t *testing.T) {
	t.Setenv("CHAT_LINK_SAFETY_ENABLED", "enabled")
	cfg := config.Load()

	a, err := New(cfg)

	if err == nil {
		t.Fatal("expected the bootstrap to refuse an unparseable CHAT_LINK_SAFETY_ENABLED")
	}
	if a != nil {
		t.Fatal("no app may be built from a configuration that was refused")
	}
	if err.Error() != "CHAT_LINK_SAFETY_ENABLED must be a valid boolean" {
		t.Fatalf("message is not the deterministic one: %v", err)
	}
}

// --- RF-21 wiring --------------------------------------------------------
//
// The review found config, wiring and documentation disagreeing about what an
// enabled-but-unbuildable checker means, so the three states are asserted on the
// wiring function itself rather than only through Config.Validate.

// Disabled (issue #807): no provider and no reconcile worker, but the link
// entities are still wired and the scan worker still exists — as the sweep that
// terminalises every pending target as unknown/disabled. A flag that stopped
// the sweep would strand rows, which is the failure issue #566 documented.
func TestWireLinkSafetyDisabledStillConverges(t *testing.T) {
	svc := &service.MessageService{}

	wiring, err := wireLinkSafety(config.Config{LinkSafetyEnabled: false}, svc, stubLinkStore{}, nil, nil, nil)
	if err != nil {
		t.Fatalf("a disabled check must need no credentials: %v", err)
	}
	if wiring.Scan == nil {
		t.Fatal("the sweep must run with the flag off")
	}
	if wiring.Reconcile != nil {
		t.Fatal("no reconcile worker may be built when the flag is off")
	}
	if wiring.Preview == nil || wiring.Announcer == nil {
		t.Fatal("the preview drain and the announcer must exist regardless of the flags")
	}
	if !svc.HasLinkSafety() {
		t.Fatal("link entities must be wired with the flag off: the backend stays the authority")
	}
}

func TestWireLinkSafetyInstallsGateWhenEnabled(t *testing.T) {
	svc := &service.MessageService{}
	cfg := config.Config{
		LinkSafetyEnabled:           true,
		LinkSafetyGoogleWebRiskKey:  "key-xyz",
		LinkSafetyCloudflareAccount: "acct-123",
		LinkSafetyCloudflareToken:   "token-abc",
	}

	wiring, err := wireLinkSafety(cfg, svc, stubLinkStore{}, nil, nil, nil)
	if err != nil {
		t.Fatalf("a valid configuration must wire: %v", err)
	}
	if !svc.HasLinkSafety() {
		t.Fatal("the flag was on and no gate was installed")
	}
	if wiring.Scan == nil {
		t.Fatal("the flag was on and no scan worker was built")
	}
	// The recovery half (issue #135). Without it an inconclusive link would be
	// permanent: the message stays published and the server's permission to fetch
	// the URL could never be restored, in either direction.
	if wiring.Reconcile == nil || !wiring.Reconcile.Ready() {
		t.Fatal("the flag was on and no reconcile worker was built")
	}
}

// The bypass this whole finding is about: enabled, the checker could not be
// built, and the service carried on with a nil gate that reads as "off". It
// must be a start-up failure instead — including for a failure mode the
// constructor might only grow later.
func TestWireLinkSafetyFailsWhenTheCheckerCannotBeBuilt(t *testing.T) {
	for name, cfg := range map[string]config.Config{
		"no credentials": {LinkSafetyEnabled: true},
		// The primary is a way the checker cannot be built too, and since issue
		// #928 it is the first one: falling through to Cloudflare alone would be
		// the configuration this issue replaced, reached by omission.
		"no web risk key": {
			LinkSafetyEnabled:           true,
			LinkSafetyCloudflareAccount: "acct-123",
			LinkSafetyCloudflareToken:   "token-abc",
		},
		"no token": {
			LinkSafetyEnabled:           true,
			LinkSafetyGoogleWebRiskKey:  "key-xyz",
			LinkSafetyCloudflareAccount: "acct-123",
		},
		"no account": {
			LinkSafetyEnabled:          true,
			LinkSafetyGoogleWebRiskKey: "key-xyz",
			LinkSafetyCloudflareToken:  "token-abc",
		},
	} {
		t.Run(name, func(t *testing.T) {
			svc := &service.MessageService{}

			_, err := wireLinkSafety(cfg, svc, stubLinkStore{}, nil, nil, nil)

			if err == nil {
				t.Fatal("the bootstrap continued with the flag on and no gate")
			}
			for _, secret := range []string{"acct-123", "token-abc", "key-xyz"} {
				if strings.Contains(err.Error(), secret) {
					t.Fatalf("the error carries a configuration value: %v", err)
				}
			}
		})
	}
}

// The message service is what the gate attaches to; without it there is nothing
// to protect, and silently returning nil would be the same bypass by another
// route.
func TestWireLinkSafetyFailsWithoutAMessageService(t *testing.T) {
	cfg := config.Config{
		LinkSafetyEnabled:           true,
		LinkSafetyGoogleWebRiskKey:  "key-xyz",
		LinkSafetyCloudflareAccount: "acct-123",
		LinkSafetyCloudflareToken:   "token-abc",
	}

	if _, err := wireLinkSafety(cfg, nil, stubLinkStore{}, nil, nil, nil); err == nil {
		t.Fatal("an enabled check with nothing to attach to must stop the bootstrap")
	}
	// And with no store either: the gate the send path consults *is* the store,
	// so a nil one is the same absent-gate bypass by another route.
	if _, err := wireLinkSafety(cfg, &service.MessageService{}, nil, nil, nil, nil); err == nil {
		t.Fatal("an enabled check with no verdict store must stop the bootstrap")
	}
}

// stubLinkStore is the RF-21 surface the bootstrap needs and nothing else. It
// answers "no verdicts, no work", which is all these wiring tests require: what
// is under test is whether the gate and the worker were installed, not what they
// decide.
type stubLinkStore struct{}

func (stubLinkStore) LoadLinkVerdicts(context.Context, []string) (map[string]urlsafety.Verdict, error) {
	return map[string]urlsafety.Verdict{}, nil
}
func (stubLinkStore) AdmitLinkScans(
	context.Context, string, []string, storage.LinkScanCapacity,
) (storage.LinkScanAdmission, error) {
	return storage.LinkScanAdmission{Result: storage.AdmissionAllowed}, nil
}
func (stubLinkStore) ClaimDueLinkScans(context.Context, int) ([]storage.LinkScanJob, error) {
	return nil, nil
}
func (stubLinkStore) BeginLinkScanSubmit(context.Context, string, int) (int, error) { return 1, nil }

func (stubLinkStore) RecordLinkScanSubmission(context.Context, string, string, int) error { return nil }

func (stubLinkStore) AdoptScanUUID(context.Context, string, string, int) error { return nil }

func (stubLinkStore) ReserveProviderSubmit(context.Context, int, time.Duration) (bool, error) {
	return true, nil
}

func (stubLinkStore) PruneLinkScanBudget(context.Context, time.Duration) error { return nil }
func (stubLinkStore) RecordLinkVerdict(context.Context, storage.LinkVerdictWrite) error {
	return nil
}
func (stubLinkStore) ResolveDecidedMessages(context.Context) (storage.ResolveSummary, error) {
	return storage.ResolveSummary{}, nil
}

func (stubLinkStore) ClaimPublishEvents(context.Context, int) ([]storage.PublishEvent, error) {
	return nil, nil
}

func (stubLinkStore) MarkPublished(context.Context, string) error { return nil }

func (stubLinkStore) CancelPublishEvent(context.Context, string) error { return nil }

func (stubLinkStore) ReopenExpiredVerdicts(context.Context) (int, error) { return 0, nil }

func (stubLinkStore) PublishOutboxBacklog(context.Context) (int, time.Duration, error) {
	return 0, 0, nil
}

func (stubLinkStore) LinkScanBacklog(context.Context) (map[string]int, time.Duration, error) {
	return map[string]int{}, 0, nil
}

// The issue #135 reconciliation half. Note what the interface does not require
// and therefore what this stub cannot provide: there is no submit, no attempt
// reset and no way to write status='pending'.

func (stubLinkStore) MessageInconclusiveURLs(
	context.Context, string, string, string,
) ([]string, error) {
	return nil, domain.ErrNotFound
}

func (stubLinkStore) MessageLinkSafety(
	context.Context, string, string, string,
) (domain.MessageLinkSafety, time.Time, error) {
	return domain.MessageLinkSafetyNone, time.Time{}, domain.ErrNotFound
}

func (stubLinkStore) ClaimManualReconcile(
	context.Context, []string,
) ([]storage.InconclusiveScan, error) {
	return nil, nil
}

func (stubLinkStore) ClaimDueInconclusiveScans(
	context.Context, int,
) ([]storage.InconclusiveScan, error) {
	return nil, nil
}

func (stubLinkStore) ReconcileLinkVerdict(
	context.Context, string, string, urlsafety.ScanEvidence,
) error {
	return nil
}

func (stubLinkStore) RefreshMessageLinkSafety(
	context.Context, string,
) ([]storage.MessageLinkSafetyChange, error) {
	return nil, nil
}

// Issue #807: the per-link read model, the target index and the preview queue.
// All of them answer "nothing", which is all wiring needs.

func (stubLinkStore) LoadLinkTargets(context.Context, []string) (map[string]storage.LinkTargetState, error) {
	return map[string]storage.LinkTargetState{}, nil
}

func (stubLinkStore) LoadLinkPreviews(context.Context, string, []string) (map[string]storage.LinkPreviewRow, error) {
	return map[string]storage.LinkPreviewRow{}, nil
}

func (stubLinkStore) LoadMessageBodies(context.Context, []string) (map[string]string, error) {
	return map[string]string{}, nil
}

func (stubLinkStore) QueueLinkPreviews(context.Context, string, []string) error { return nil }

func (stubLinkStore) MessagesReferencingLink(context.Context, string, string, string, int) ([]storage.LinkReference, error) {
	return nil, nil
}

func (stubLinkStore) LinkWorkspacesReferencing(context.Context, string) ([]string, error) {
	return nil, nil
}

func (stubLinkStore) RevokeLinkPreviews(context.Context, string) ([]storage.LinkPreviewRow, error) {
	return nil, nil
}

func (stubLinkStore) BeginLinkFanout(context.Context, string, string, string) (storage.LinkFanout, error) {
	return storage.LinkFanout{}, nil
}

func (stubLinkStore) ClaimDueLinkFanouts(context.Context, int) ([]storage.LinkFanout, error) {
	return nil, nil
}

func (stubLinkStore) AdvanceLinkFanout(context.Context, storage.LinkFanout, string) error { return nil }
func (stubLinkStore) FinishLinkFanout(context.Context, storage.LinkFanout) error          { return nil }

func (stubLinkStore) TerminalizeExpiredLinkScans(context.Context) ([]string, error) { return nil, nil }

func (stubLinkStore) TerminalizePendingLinkScansDisabled(context.Context) ([]string, error) {
	return nil, nil
}

func (stubLinkStore) RecordLinkTargetTerminal(context.Context, string, string) error { return nil }

func (stubLinkStore) ClaimDueLinkPreviews(context.Context, int) ([]storage.LinkPreviewJob, error) {
	return nil, nil
}

func (stubLinkStore) CompleteLinkPreview(context.Context, storage.LinkPreviewJob, storage.LinkPreviewResult) (storage.LinkPreviewRow, error) {
	return storage.LinkPreviewRow{}, nil
}

func (stubLinkStore) FailLinkPreview(context.Context, storage.LinkPreviewJob, string, bool) (storage.LinkPreviewRow, error) {
	return storage.LinkPreviewRow{}, nil
}

func (stubLinkStore) TerminalizeExpiredLinkPreviews(context.Context) ([]storage.LinkPreviewRow, error) {
	return nil, nil
}

func (stubLinkStore) DrainLinkPreviewsDisabled(context.Context) ([]storage.LinkPreviewRow, error) {
	return nil, nil
}

func (stubLinkStore) LinkPreviewBacklog(context.Context) (int, error) { return 0, nil }

// Issue #821. message.created carries the message's priority, because that
// payload is what a delivery decision is made from — RecipientPolicy.PolicyFor
// receives the whole MessagePayload — so a policy that later weighs priority
// reads it from the event it already has, with no second contract.
func TestDomainMessageToWSPayloadCarriesPriority(t *testing.T) {
	for _, priority := range []domain.MessagePriority{
		domain.MessagePriorityStandard,
		domain.MessagePriorityImportant,
		domain.MessagePriorityUrgent,
	} {
		t.Run(string(priority), func(t *testing.T) {
			got := domainMessageToWSPayload(domain.Message{
				ID: "message-1", WorkspaceID: "workspace-1", ChannelID: "channel-1",
				SenderID: "user-1", BodyText: "hello", Priority: priority,
			})
			if got.Priority != string(priority) {
				t.Fatalf("payload priority = %q, want %q", got.Priority, priority)
			}
		})
	}
}

// A Message built by a projection that does not carry the column still puts a
// real priority on the socket. The default is the one that claims nothing, so a
// missing value can never read as an escalation.
func TestDomainMessageToWSPayloadDefaultsMissingPriorityToStandard(t *testing.T) {
	got := domainMessageToWSPayload(domain.Message{ID: "message-1", SenderID: "user-1"})
	if got.Priority != string(domain.MessagePriorityStandard) {
		t.Fatalf("payload priority = %q, want standard", got.Priority)
	}
}

// Deleting a message does not change what it asked for. The removal path blanks
// the body, the quote and the attachments — priority is not content, and is not
// among them.
func TestDomainMessageToWSPayloadKeepsPriorityOnARemovedMessage(t *testing.T) {
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", SenderID: "user-1", BodyText: "hello",
		Priority: domain.MessagePriorityUrgent, Status: domain.MessageStatusDeleted,
	})
	if !got.IsRemoved || got.BodyText != "" {
		t.Fatalf("expected a removed message with no body: %+v", got)
	}
	if got.Priority != string(domain.MessagePriorityUrgent) {
		t.Fatalf("removed message priority = %q, want urgent", got.Priority)
	}
}

// Issue #824. message.created carries the flag, because the payload is the
// message: a client that inserts from this event and one that reloads over HTTP
// must render the same thing, and a request carried by only one path is a
// confirmation button that appears after a refresh and not before.
func TestDomainMessageToWSPayloadCarriesTheAcknowledgementRequest(t *testing.T) {
	for _, required := range []bool{false, true} {
		got := domainMessageToWSPayload(domain.Message{
			ID: "message-1", SenderID: "user-1", BodyText: "confirm please",
			AcknowledgementRequired: required,
		})
		if got.AcknowledgementRequired != required {
			t.Fatalf("payload acknowledgement_required = %v, want %v", got.AcknowledgementRequired, required)
		}
	}
}

// Deleting a message does not change what it asked for. The removal path blanks
// the body, the quote and the attachments; what the author requested is not
// content and is not among them.
func TestDomainMessageToWSPayloadKeepsTheAcknowledgementRequestOnARemovedMessage(t *testing.T) {
	got := domainMessageToWSPayload(domain.Message{
		ID: "message-1", SenderID: "user-1", BodyText: "hello",
		AcknowledgementRequired: true, Status: domain.MessageStatusDeleted,
	})
	if !got.IsRemoved || got.BodyText != "" {
		t.Fatalf("expected a removed message with no body: %+v", got)
	}
	if !got.AcknowledgementRequired {
		t.Fatal("a removed message must still say what it had asked for")
	}
}

func TestHubBroadcasterPublishesPerLinkUpdate(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 1)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-link-update-broadcaster")
	t.Cleanup(hub.Shutdown)
	updatedAt := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)

	(&hubBroadcaster{hub: hub}).PublishMessageLinkUpdated(
		t.Context(), "workspace-1", "channel", "channel-1", "message-1", domain.MessageLink{
			Ordinal: 1, TargetKey: domain.LinkTargetKey("https://site.example/"),
			Text: "site.example", URL: "https://site.example/", Hostname: "site.example",
			Safety: domain.LinkSafetySafe, Click: domain.LinkClickDirect, Href: "https://site.example/", UpdatedAt: updatedAt,
			Preview: &domain.LinkPreview{State: domain.LinkPreviewReady, Hostname: "site.example", Title: "Site", ImageID: "img-1", ImageWidth: 480, ImageHeight: 320},
		})

	events := publishedEvents(t, bus, 1)
	link := events[0].LinkUpdate
	if events[0].Type != ws.EventTypeMessageLinkUpdated || link == nil || link.MessageID != "message-1" ||
		link.Link.Ordinal != 1 || link.Link.TargetKey != domain.LinkTargetKey("https://site.example/") || link.Link.Safety != "safe" || link.Link.Click != "direct" || link.Link.Href != "https://site.example/" ||
		link.Link.Preview == nil || link.Link.Preview.State != "ready" || link.Link.Preview.ImageID != "img-1" || link.Link.Preview.ImageWidth != 480 {
		t.Fatalf("unexpected per-link update: %+v", events[0])
	}
	if got := domainLinksToWSPayload(nil); got != nil {
		t.Fatalf("no links must map to a nil slice, got %+v", got)
	}
}

// Issue #825/#846. message.created carries the flag, for the same reason
// AcknowledgementRequired does: a message inserted from this event and the same
// message after a reload must render identically, so the persistent-reminder
// notice must not appear only after a refresh.
func TestDomainMessageToWSPayloadCarriesPersistentNotifications(t *testing.T) {
	for _, persistent := range []bool{false, true} {
		got := domainMessageToWSPayload(domain.Message{
			ID: "message-1", SenderID: "user-1", BodyText: "keep reminding me",
			PersistentNotifications: persistent,
		})
		if got.PersistentNotifications != persistent {
			t.Fatalf("payload persistent_notifications = %v, want %v", got.PersistentNotifications, persistent)
		}
	}
}

func TestDomainMessageToWSPayloadCarriesAndRedactsWebhookAttachments(t *testing.T) {
	cards := []domain.WebhookAttachment{{Type: domain.WebhookAttachmentTypeCard, Title: "Build", Severity: domain.WebhookSeveritySuccess}}
	mentions := []domain.WebhookMention{{Type: "user", ID: "11111111-1111-4111-8111-111111111111", Label: "Alice"}}
	active := domainMessageToWSPayload(domain.Message{
		ID: "message-1", SenderID: "wh-1", IsIntegration: true, Kind: domain.MessageKindUser,
		ChannelID:          "ch-1",
		BodyText:           "Oi @[Alice](mention:user:11111111-1111-4111-8111-111111111111)",
		WebhookAttachments: cards,
		WebhookMentions:    mentions,
	})
	if len(active.WebhookAttachments) != 1 || active.WebhookAttachments[0].Title != "Build" {
		t.Fatalf("expected active webhook attachments, got %+v", active.WebhookAttachments)
	}
	if len(active.WebhookMentions) != 1 || active.WebhookMentions[0].Label != "Alice" {
		t.Fatalf("expected active webhook mentions, got %+v", active.WebhookMentions)
	}
	if active.NotificationPolicy == nil || len(active.NotificationPolicy.NamedUserIDs) != 1 || active.NotificationPolicy.NamedUserIDs[0] != "11111111-1111-4111-8111-111111111111" {
		t.Fatalf("expected NamedUserIDs on NotificationPolicy, got %+v", active.NotificationPolicy)
	}
	removed := domainMessageToWSPayload(domain.Message{
		ID: "message-1", SenderID: "wh-1", IsIntegration: true, BodyText: "ok",
		Status: domain.MessageStatusDeleted, WebhookAttachments: cards, WebhookMentions: mentions,
	})
	if !removed.IsRemoved || len(removed.WebhookAttachments) != 0 || len(removed.WebhookMentions) != 0 {
		t.Fatalf("removed message must withhold webhook_attachments and webhook_mentions, got %+v %+v", removed.WebhookAttachments, removed.WebhookMentions)
	}
}

// The adapter relays the stored position and none of the counts beside it
// (issue #1222), and the read counts hint stays closed without its option.
func TestHubBroadcasterPublishesTheReadCursorWithoutCounts(t *testing.T) {
	bus := &captureBroadcastBus{published: make(chan ws.Event, 2)}
	hub := ws.NewHub(ws.NopAuthorizer{}, slog.Default(), bus, "test-read-cursor")
	t.Cleanup(hub.Shutdown)
	messageID, seq, first := "message-1", int64(41), int64(42)
	at := time.Date(2026, 7, 15, 7, 3, 0, 0, time.FixedZone("BRT", -3*3600))

	broadcaster := &hubBroadcaster{hub: hub}
	broadcaster.InvalidateReadCounts("workspace-1", "dm", "dm-1")
	broadcaster.PublishReadCursorUpdated(t.Context(), "workspace-1", "dm", "dm-1", "user-1", domain.ConversationReadState{
		UnreadCount: 7, UnreadMentionCount: 5, UnreadEpoch: 2, FirstUnreadSeq: &first, ReadSeq: &seq,
		ReadThrough: &domain.ReadThrough{CreatedAt: at, MessageID: &messageID, Seq: &seq},
	})

	event := publishedEvents(t, bus, 1)[0]
	if event.Type != ws.EventTypeReadCursorUpdated || event.TargetType != ws.TargetTypeDM || event.RecipientUserID != "user-1" {
		t.Fatalf("published %+v", event)
	}
	encoded, err := json.Marshal(event.ReadCursor)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	want := `{"unread_epoch":2,"read_through":{"created_at":"2026-07-15T10:03:00Z","message_id":"message-1","message_seq":"41"},"read_seq":"41"}`
	if string(encoded) != want {
		t.Fatalf("read_cursor = %s, want %s", encoded, want)
	}
}
