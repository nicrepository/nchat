package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"flag"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

func testCA(t *testing.T) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "registrar test CA"},
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "ca.crt")
	if err = os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRegistryTransportRequiresVerifiedTLS(t *testing.T) {
	t.Setenv("PGSSLMODE", "")
	ca := testCA(t)
	for dsn, want := range map[string]bool{
		"host=db.internal user=r dbname=n sslmode=verify-full sslrootcert=" + ca: true,
		"host=/pgsocket user=r dbname=n":                                         true,
		"host=db.internal user=r dbname=n sslmode=verify-ca sslrootcert=" + ca:   false,
		"host=db.internal user=r dbname=n sslmode=require":                       false,
		"host=db.internal user=r dbname=n sslmode=prefer":                        false,
		"host=db.internal user=r dbname=n sslmode=disable":                       false,
		"host=db.internal user=r dbname=n sslmode=verify-full":                   false,
	} {
		cfg, err := pgx.ParseConfig(dsn)
		if err != nil {
			t.Fatal(err)
		}
		if got := authenticatedTransport(cfg); got != want {
			t.Errorf("transport for %q = %v", dsn, got)
		}
	}
}

func TestRegisterFailsClosedWithoutDatabase(t *testing.T) {
	store := signatures.Store{Root: t.TempDir()}
	t.Setenv("DATABASE_URL", "")
	if err := register(context.Background(), store, t.TempDir(), time.Hour); err == nil {
		t.Fatal("registration without database identity")
	}
	t.Setenv("DATABASE_URL", "host=db.internal user=r dbname=n sslmode=disable")
	if err := register(context.Background(), store, t.TempDir(), time.Hour); err == nil {
		t.Fatal("plaintext database transport accepted")
	}
	t.Setenv("DATABASE_URL", "host="+t.TempDir()+" user=r dbname=n connect_timeout=1")
	if err := register(context.Background(), store, t.TempDir(), time.Hour); err == nil {
		t.Fatal("unavailable database reported success")
	}
	t.Setenv("DATABASE_URL", "postgres://%zz")
	if err := register(context.Background(), store, t.TempDir(), time.Hour); err == nil {
		t.Fatal("malformed DSN accepted")
	}
}

func runWith(t *testing.T, args ...string) error {
	t.Helper()
	previous, previousArgs := flag.CommandLine, os.Args
	t.Cleanup(func() { flag.CommandLine, os.Args = previous, previousArgs })
	flag.CommandLine = flag.NewFlagSet("clamav-signatures", flag.ContinueOnError)
	os.Args = append([]string{"clamav-signatures"}, args...)
	return run()
}

func TestRunRegisterAndGatedUpdateFailClosed(t *testing.T) {
	tools := t.TempDir()
	if err := os.WriteFile(filepath.Join(tools, "freshclam"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil { //nolint:gosec // Test-only fake.
		t.Fatal(err)
	}
	t.Setenv("PATH", tools)
	t.Setenv("DATABASE_URL", "")
	store := t.TempDir()
	if err := runWith(t, "--mode=register", "--max-age=1h", "--store="+store, "--registrations="+t.TempDir()); err == nil {
		t.Fatal("register without database identity succeeded")
	}
	if err := runWith(t, "--mode=register", "--max-age=0s"); err == nil {
		t.Fatal("register without approved age succeeded")
	}
	if err := runWith(t, "--mode=update", "--max-age=1h", "--store="+store, "--mirror=https://mirror.internal"); err == nil {
		t.Fatal("failed download reported success")
	}
	if _, err := os.Stat(filepath.Join(store, "state.json")); err == nil {
		t.Fatal("failed update published state")
	}
}
