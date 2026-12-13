package main

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

// pgRegistry reaches only the two functions granted to nchat_signature_registrar.
// Each call is one statement, so each registration is its own transaction.
type pgRegistry struct{ conn *pgx.Conn }

func (r pgRegistry) Register(ctx context.Context, m signatures.Manifest) error {
	var outcome string
	return r.conn.QueryRow(ctx, "SELECT files.register_signature_generation($1,$2,$3,$4)",
		m.ID(), m.Engine, m.DailyVersion, m.DatabaseTime).Scan(&outcome)
}

func (r pgRegistry) Retire(ctx context.Context, loaded string) error {
	var retired int
	return r.conn.QueryRow(ctx, "SELECT files.retire_superseded_signature_generations($1)", loaded).Scan(&retired)
}

// register opens the database before the costly verification, so a missing
// identity fails fast. Driver errors may carry connection details and are
// never printed; main reports a fixed message.
func register(ctx context.Context, store signatures.Store, registrations string, age time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	cfg, err := pgx.ParseConfig(os.Getenv("DATABASE_URL"))
	if err != nil || os.Getenv("DATABASE_URL") == "" || !authenticatedTransport(cfg) {
		return signatures.ErrUntrusted
	}
	cfg.ConnectTimeout = 10 * time.Second
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close(context.Background()) }()
	return store.Register(ctx, registrations, time.Now().UTC(), age, pgRegistry{conn})
}

// authenticatedTransport accepts verify-full with an explicit CA, or a local
// Unix socket used only by the isolated fixture. No plaintext fallback.
func authenticatedTransport(cfg *pgx.ConnConfig) bool {
	if len(cfg.Fallbacks) != 0 {
		return false
	}
	if strings.HasPrefix(cfg.Host, "/") {
		return cfg.TLSConfig == nil
	}
	tls := cfg.TLSConfig
	return tls != nil && !tls.InsecureSkipVerify && tls.ServerName == cfg.Host && tls.RootCAs != nil
}
