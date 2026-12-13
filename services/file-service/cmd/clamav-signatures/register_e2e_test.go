package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

// Runs only inside the pinned ClamAV image with an owned PostgreSQL socket
// (scripts/testing/signature-registrar-postgres.sh): real sigtool, clamscan,
// helper binary and SQL functions.
func TestRegistrarEndToEnd(t *testing.T) {
	if os.Getenv("NCHAT_REGISTRAR_E2E") != "owned-network-none" {
		t.Skip("requires the isolated registrar fixture")
	}
	store, m := e2eStore(t)
	id := m.ID()
	attestations := t.TempDir()
	dsn := func(user string) string {
		return "host=/pgsocket dbname=" + os.Getenv("REGISTRAR_DB") + " user=" + user
	}

	runHelper(t, 1, store.Root, attestations, "host=/pgsocket-missing dbname=x user=nchat_fixture_registrar connect_timeout=2", "database unavailable")
	runHelper(t, 1, store.Root, attestations, dsn("nchat_fixture_norole"), "login without registrar role")
	requireNoAttestation(t, attestations, id)

	runHelper(t, 0, store.Root, attestations, dsn("nchat_fixture_registrar"), "legitimate generation")
	if _, err := os.Stat(filepath.Join(attestations, id)); err != nil {
		t.Fatal("registered generation not attested")
	}
	requireRegistrations(t, dsn("nchat_migrator"), id, 1)
	requireSuccess(t, os.Remove(filepath.Join(attestations, id)))
	runHelper(t, 0, store.Root, attestations, dsn("nchat_fixture_registrar"), "idempotent re-registration")
	requireRegistrations(t, dsn("nchat_migrator"), id, 1)
	requireSuccess(t, store.Acknowledge(signatures.Evidence{Generation: id, LoadedAt: time.Now().UTC()}))
	runHelper(t, 0, store.Root, attestations, dsn("nchat_fixture_registrar"), "Guardian-loaded generation retires predecessors")

	for name, alter := range map[string]func([]byte) []byte{"tampered signed payload": tamper, "CLD-form daily": cldForm} {
		forged := forgedStore(t, store, id, alter)
		forgedAttestations := t.TempDir()
		runHelper(t, 1, forged, forgedAttestations, dsn("nchat_fixture_registrar"), name)
		requireNoAttestation(t, forgedAttestations, id)
	}
}

func requireSuccess(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func e2eStore(t *testing.T) (signatures.Store, signatures.Manifest) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	store := signatures.Store{Root: t.TempDir()}
	candidate := filepath.Join(store.Root, ".candidate-e2e")
	requireSuccess(t, signatures.CopyDatabases("/var/lib/clamav", candidate))
	m, err := signatures.Verify(ctx, candidate, time.Now().UTC(), 365*24*time.Hour)
	requireSuccess(t, err)
	requireSuccess(t, store.WithLock(func() error { return store.Promote(candidate, m, time.Now().UTC()) }))
	return store, m
}

func runHelper(t *testing.T, want int, store, attestations, dsn, label string) {
	t.Helper()
	cmd := exec.Command(os.Getenv("REGISTRAR_HELPER"), "--mode=register", "--max-age=8760h", //nolint:gosec // Fixture-controlled helper path.
		"--store="+store, "--registrations="+attestations)
	cmd.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/tmp", "TMPDIR=/tmp",
		"DATABASE_URL=" + dsn, "GOCOVERDIR=" + os.Getenv("GOCOVERDIR")}
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	err := cmd.Run()
	got := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		got = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(output.String(), "pgsocket") || strings.Contains(output.String(), "nchat_fixture") {
		t.Fatalf("%s: helper output leaked connection details", label)
	}
	if got != want {
		t.Fatalf("%s: exit %d, want %d: %s", label, got, want, output.String())
	}
	t.Logf("%s: exit %d (%s)", label, got, strings.TrimSpace(output.String()))
}

func requireNoAttestation(t *testing.T, dir, id string) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(dir, id)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("failed registration left an attestation")
	}
}

func requireRegistrations(t *testing.T, dsn, id string, want int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, dsn)
	requireSuccess(t, err)
	defer func() { _ = conn.Close(ctx) }()
	var count int
	var by string
	requireSuccess(t, conn.QueryRow(ctx, `SELECT count(*), coalesce(max(registered_by),'') FROM files.scan_receipt_generations
		WHERE generation=$1 AND revoked_at IS NULL AND valid_until IS NULL`, id).Scan(&count, &by))
	if count != want || by != "nchat_fixture_registrar" {
		t.Fatalf("registry has %d rows by %q for the generation", count, by)
	}
}

// forgedStore publishes altered bytes under the genuine generation name.
func forgedStore(t *testing.T, genuine signatures.Store, id string, alter func([]byte) []byte) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, id)
	requireSuccess(t, os.Mkdir(dir, 0700))
	forged, err := os.OpenRoot(dir)
	requireSuccess(t, err)
	defer func() { _ = forged.Close() }()
	for _, name := range []string{"main.cvd", "daily.cvd", "bytecode.cvd"} {
		data, err := os.ReadFile(filepath.Join(genuine.Root, id, name)) //nolint:gosec // Fixture path.
		requireSuccess(t, err)
		if name == "daily.cvd" {
			data = alter(data)
		}
		requireSuccess(t, forged.WriteFile(name, data, 0600))
	}
	state, err := json.Marshal(signatures.State{Active: id})
	requireSuccess(t, err)
	requireSuccess(t, os.WriteFile(filepath.Join(root, "state.json"), state, 0600))
	return root
}

func tamper(data []byte) []byte {
	out := append([]byte(nil), data...)
	out[len(out)/2] ^= 0xff
	return out
}

// cldForm keeps the signed CVD header over an uncompressed payload, the shape
// FreshClam produces when it rebuilds a database from incremental CDIFFs.
func cldForm(data []byte) []byte {
	reader, err := gzip.NewReader(bytes.NewReader(data[512:]))
	if err != nil {
		panic(err)
	}
	payload, err := io.ReadAll(reader)
	if err != nil {
		panic(err)
	}
	return append(append([]byte(nil), data[:512]...), payload...)
}
