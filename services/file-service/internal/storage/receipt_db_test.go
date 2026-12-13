package storage

import (
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantest"
)

func TestReceiptDBTransportRequiresVerifiedSQLPeer(t *testing.T) {
	server, _ := guardiantest.Pair(t)
	ca := filepath.Join(server.Directory, "ca.crt")
	for _, tc := range []struct {
		name, dsn string
		allowed   bool
	}{
		{"fixture Unix socket", "host=/pgsocket dbname=fixture sslmode=disable", true},
		{"different socket", "host=/tmp dbname=fixture sslmode=disable", false},
		{"verified TCP", "host=postgres.fixture.test dbname=fixture sslmode=verify-full sslrootcert=" + ca, true},
		{"encryption only", "host=postgres.fixture.test dbname=fixture sslmode=require", false},
		{"plaintext", "host=postgres.fixture.test dbname=fixture sslmode=disable", false},
		{"unverified fallback", "host=postgres.fixture.test dbname=fixture sslmode=prefer", false},
		{"alternate host", "host=postgres.fixture.test,other.fixture.test dbname=fixture sslmode=verify-full sslrootcert=" + ca, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg, err := pgxpool.ParseConfig(tc.dsn)
			if err != nil {
				t.Fatal(err)
			}
			if allowed := receiptDBTransport(cfg); allowed != tc.allowed {
				t.Fatalf("transport allowed = %v, want %v", allowed, tc.allowed)
			}
		})
	}
}
