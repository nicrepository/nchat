package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

const fixtureFilerKey = "nchat/security-fixtures/original"

func fixtureFiler() string {
	scheme := "http"
	if os.Getenv("NCHAT_FILER_HTTPS") == "1" {
		scheme = "https"
	}
	return scheme + "://127.0.0.1:8888/" + fixtureFilerKey
}

func TestOwnedFilerReadIdentityCannotModifyOriginal(t *testing.T) {
	if os.Getenv("NCHAT_FILER_TEST") != "owned-network-none" {
		t.Skip("requires scripts/testing/seaweed-filer-isolated.sh")
	}
	writer := fixtureFilerToken(t, "write.key")
	reader := fixtureFilerToken(t, "read.key")
	client := &http.Client{Timeout: time.Second}
	seedFilerFixture(t, client, writer)
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		t.Run(method, func(t *testing.T) { expectReaderRefused(t, client, method, reader) })
	}
	status, body := filerFixtureRequest(t, client, http.MethodGet, reader, "")
	if status != http.StatusOK || body != "original fixture" {
		t.Error("read-only identity did not preserve the original")
	}
	if os.Getenv("NCHAT_FILER_HTTPS") == "1" {
		t.Run("file-service read-only client", testProtectedReadAgainstFiler)
	}
	status, _ = filerFixtureRequest(t, client, http.MethodDelete, writer, "")
	if status < 200 || status >= 300 {
		t.Errorf("authorized cleanup returned %d", status)
	}
}

func expectReaderRefused(t *testing.T, client *http.Client, method, reader string) {
	t.Helper()
	status, _ := filerFixtureRequest(t, client, method, reader, "other fixture")
	if status != http.StatusUnauthorized && status != http.StatusForbidden {
		t.Errorf("reader mutation %s returned %d", method, status)
	}
}

func testProtectedReadAgainstFiler(t *testing.T) {
	ctx := t.Context()
	store := fixtureStore(t, false)
	if err := store.Ping(ctx); err != nil {
		t.Fatal("authenticated readiness failed", err)
	}
	stream, err := store.Open(ctx, fixtureFilerKey)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stream.Close() }()
	body, err := io.ReadAll(io.LimitReader(stream, 1024))
	if err != nil || string(body) != "original fixture" {
		t.Fatal("protected store did not read the original")
	}
	if err := store.Delete(ctx, fixtureFilerKey); err == nil {
		t.Fatal("scanner store accepted cleanup")
	}
}

func fixtureFilerToken(t *testing.T, filename string) string {
	t.Helper()
	root, err := os.OpenRoot("/test")
	if err != nil {
		t.Fatal("missing isolated credential mount")
	}
	defer func() { _ = root.Close() }()
	key, err := readFilerKey(root, filename)
	if err != nil {
		t.Fatal("missing isolated credentials")
	}
	proof, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"exp": time.Now().Add(time.Minute).Unix()}).SignedString(key)
	if err != nil {
		t.Fatal("unable to mint fixture credentials")
	}
	return proof
}

func seedFilerFixture(t *testing.T, client *http.Client, writer string) {
	t.Helper()
	until := time.Now().Add(15 * time.Second)
	for time.Now().Before(until) {
		status, _ := filerFixtureRequest(t, client, http.MethodPost, writer, "original fixture")
		if status >= 200 && status < 300 {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("isolated filer did not accept writer fixture")
}

func filerFixtureRequest(t *testing.T, client *http.Client, method, token, data string) (int, string) {
	t.Helper()
	buffer := new(bytes.Buffer)
	form := multipart.NewWriter(buffer)
	if data != "" {
		part, err := form.CreateFormFile("file", "original")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.WriteString(part, data)
	}
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, fixtureFiler(), buffer)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+token)
	reply, err := client.Do(req)
	if err != nil {
		return 0, ""
	}
	defer func() { _ = reply.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(reply.Body, 1024))
	if err != nil {
		t.Fatal(err)
	}
	return reply.StatusCode, string(body)
}

// fixtureStore dials loopback and verifies the fixture certificate by its DNS
// SAN, the same pinned path the deployed workloads use.
func fixtureStore(t *testing.T, writes bool) *SeaweedFSStore {
	t.Helper()
	store, err := NewPinnedSeaweedFSStore("https://127.0.0.1:8888", 2*time.Second, "/test", writes,
		FilerTLS{ServerName: os.Getenv("NCHAT_FILER_TLS_SERVER_NAME"), CAFile: "/test/tls.crt"})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

// Budgets are measured from the container start. With -master.peers=none the
// single master resumes raft at once; without it a restart waits a random
// 10-20 s election, which the leader budget is meant to catch, not absorb.
const (
	masterOrigin    = "http://127.0.0.1:9333"
	listenBudget    = 10 * time.Second
	leaderBudget    = 10 * time.Second
	readinessBudget = 20 * time.Second
	// assignBudget covers the 4.55 master warm-up: after a restart it answers
	// /dir/assign with 503 "topology is still loading" for about 15 s while
	// reads are already served. Writes wait for it; reads must not.
	assignBudget = 30 * time.Second
	// readinessGrace bounds how long after a signal the path it announces may
	// still refuse. A larger gap means the signal lies.
	readinessGrace = 2 * time.Second
)

type fixtureObject struct {
	key  string
	data []byte
}

type persistentPhase struct {
	write, present, absent []fixtureObject
	cleanup                bool
}

// persistentPhases is the lifecycle scripts/testing/seaweed-filer-isolated.sh
// drives: install and restart on 4.29, upgrade and restart on 4.55, then a
// cold backup (taken before the upgrade) restored into a new volume.
func persistentPhases() map[string]persistentPhase {
	small := fixtureObject{"nchat/op2/small", []byte("original fixture")}
	large := fixtureObject{"nchat/op2/large", fixtureBytes(5 << 20)}
	after := fixtureObject{"nchat/op2/after-upgrade", []byte("written after the upgrade")}
	base := []fixtureObject{small, large}
	restored := persistentPhase{present: base, absent: []fixtureObject{after}}
	final := restored
	final.cleanup = true
	return map[string]persistentPhase{
		"install":          {write: base},
		"restart":          {present: base},
		"upgrade":          {present: base, write: []fixtureObject{after}},
		"restart-upgraded": {present: []fixtureObject{small, large, after}},
		"restore":          restored,
		"restart-restored": restored,
		"upgrade-restored": final,
	}
}

// fixtureBytes is deterministic so every phase knows the expected digest
// without state crossing the container boundary.
func fixtureBytes(size int) []byte {
	out := make([]byte, 0, size+sha256.Size)
	block := sha256.Sum256([]byte("nchat-1244 persistent fixture"))
	for len(out) < size {
		out = append(out, block[:]...)
		block = sha256.Sum256(block[:])
	}
	return out[:size]
}

func TestOwnedFilerPersistentUpgrade(t *testing.T) {
	name := os.Getenv("NCHAT_FILER_UPGRADE_PHASE")
	if os.Getenv("NCHAT_FILER_TEST") != "owned-network-none" || name == "" {
		t.Skip("requires scripts/testing/seaweed-filer-isolated.sh --upgrade or --control")
	}
	phase, known := persistentPhases()[name]
	if !known {
		t.Fatal("unknown persistent-volume phase")
	}
	store := fixtureStore(t, true)
	started := containerStart(t)
	ready := awaitFilerBoot(t, started)
	awaitFirstRead(t, store, phase.present, ready)
	for _, object := range phase.present {
		checkObject(t, store, object)
	}
	awaitDataPath(t, store, awaitStage(t, started, "master assigns file ids", assignBudget, assignReady))
	for _, object := range phase.write {
		writeObject(t, store, object)
		checkObject(t, store, object)
	}
	for _, object := range phase.absent {
		expectAbsent(t, store, object)
	}
	if phase.cleanup {
		removeObjects(t, store, phase.present)
	}
}

func removeObjects(t *testing.T, store *SeaweedFSStore, objects []fixtureObject) {
	t.Helper()
	for _, object := range objects {
		if err := store.Delete(t.Context(), object.key); err != nil {
			t.Fatal(err)
		}
		expectAbsent(t, store, object)
	}
}

func containerStart(t *testing.T) time.Time {
	t.Helper()
	ms, err := strconv.ParseInt(os.Getenv("NCHAT_FILER_STARTED_AT_MS"), 10, 64)
	if err != nil {
		t.Fatal("missing container start time")
	}
	return time.UnixMilli(ms)
}

// awaitFirstRead proves the readiness signal for reads: an object stored
// before this boot must be served within readinessGrace of it.
func awaitFirstRead(t *testing.T, store *SeaweedFSStore, present []fixtureObject, ready time.Time) {
	t.Helper()
	if len(present) == 0 {
		return
	}
	for deadline := ready.Add(readinessGrace); ; time.Sleep(100 * time.Millisecond) {
		stream, err := store.Open(t.Context(), present[0].key)
		if err == nil {
			_ = stream.Close()
			t.Logf("read path ready %.2fs after the readiness signal", time.Since(ready).Seconds())
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("read path unavailable %s after the readiness signal: %v", readinessGrace, err)
		}
	}
}

// assignReady asks the master for a file id, which is what every write needs.
// An assignment reserves an id only; nothing is stored.
func assignReady(ctx context.Context) error {
	return expectStatus(ctx, masterOrigin+"/dir/assign", http.StatusOK)
}

// awaitFilerBoot separates the boot signals so a failure names the one that
// broke: process listening, raft leader, master /readyz where it exists (4.55),
// then Filer /healthz, the readiness signal on both versions.
//
// Master /readyz is not the readiness signal: with -master.peers=none it turns
// 200 as soon as raft resumes, about 4 s before the volume server and the Filer
// serve data. Filer /healthz needs no JWT and turns 200 with the data path.
func awaitFilerBoot(t *testing.T, started time.Time) time.Time {
	t.Helper()
	awaitStage(t, started, "master listening", listenBudget, masterListening)
	awaitStage(t, started, "raft leader", leaderBudget, leaderElected)
	if os.Getenv("NCHAT_FILER_MASTER_READYZ") == "1" {
		awaitStage(t, started, "master /readyz", leaderBudget, func(ctx context.Context) error {
			return expectStatus(ctx, masterOrigin+"/readyz", http.StatusOK)
		})
	}
	return awaitStage(t, started, "readiness Filer /healthz", readinessBudget, func(ctx context.Context) error {
		return expectStatus(ctx, "https://127.0.0.1:8888/healthz", http.StatusOK)
	})
}

func awaitStage(t *testing.T, started time.Time, name string, budget time.Duration, probe func(context.Context) error) time.Time {
	t.Helper()
	for deadline := started.Add(budget); ; time.Sleep(100 * time.Millisecond) {
		err := probe(t.Context())
		now := time.Now()
		if err == nil {
			t.Logf("stage %q reached %.2fs after container start", name, now.Sub(started).Seconds())
			return now
		}
		if now.After(deadline) {
			t.Fatalf("stage %q not reached within %s of container start: %v", name, budget, err)
		}
	}
}

func masterListening(ctx context.Context) error {
	conn, err := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", "127.0.0.1:9333")
	if err == nil {
		_ = conn.Close()
	}
	return err
}

func leaderElected(ctx context.Context) error {
	reply, err := probeGet(ctx, masterOrigin+"/cluster/status")
	if err != nil {
		return err
	}
	defer func() { _ = reply.Body.Close() }()
	var status struct{ IsLeader bool }
	if err := json.NewDecoder(io.LimitReader(reply.Body, 4096)).Decode(&status); err != nil || !status.IsLeader {
		return errors.New("no raft leader yet")
	}
	return nil
}

func expectStatus(ctx context.Context, target string, want int) error {
	reply, err := probeGet(ctx, target)
	if err != nil {
		return err
	}
	_ = reply.Body.Close()
	if reply.StatusCode != want {
		return fmt.Errorf("status %d", reply.StatusCode)
	}
	return nil
}

// probeGet trusts the fixture through SSL_CERT_FILE and its IP SAN; the
// probes stand in for the kubelet, not for the file-service client.
func probeGet(ctx context.Context, target string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	return (&http.Client{Timeout: time.Second}).Do(req)
}

// awaitDataPath proves the write signal: a write, read and delete must
// round-trip within readinessGrace of the master assigning file ids.
func awaitDataPath(t *testing.T, store *SeaweedFSStore, ready time.Time) {
	t.Helper()
	probe := fixtureObject{"nchat/op2/probe", []byte("data path probe")}
	for deadline := ready.Add(readinessGrace); ; time.Sleep(100 * time.Millisecond) {
		err := roundTrip(t.Context(), store, probe)
		if err == nil {
			t.Logf("write path ready %.2fs after the master assigned file ids", time.Since(ready).Seconds())
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("write path unavailable %s after the master assigned file ids: %v", readinessGrace, err)
		}
	}
}

func roundTrip(ctx context.Context, store *SeaweedFSStore, object fixtureObject) error {
	if _, err := store.Put(ctx, object.key, bytes.NewReader(object.data)); err != nil {
		return err
	}
	stream, err := store.Open(ctx, object.key)
	if err != nil {
		return err
	}
	data, err := io.ReadAll(io.LimitReader(stream, int64(len(object.data))+1))
	_ = stream.Close()
	if err != nil || !bytes.Equal(data, object.data) {
		return errors.New("probe read back different bytes")
	}
	return store.Delete(ctx, object.key)
}

func writeObject(t *testing.T, store *SeaweedFSStore, object fixtureObject) {
	t.Helper()
	size, err := store.Put(t.Context(), object.key, bytes.NewReader(object.data))
	if err != nil || size != int64(len(object.data)) {
		t.Fatalf("%s: write returned %d, %v", object.key, size, err)
	}
}

// checkObject compares the whole object by SHA-256 and a tail by HTTP Range.
func checkObject(t *testing.T, store *SeaweedFSStore, object fixtureObject) {
	t.Helper()
	whole := readObject(t, object.key, func(ctx context.Context) (io.ReadCloser, error) {
		return store.Open(ctx, object.key)
	}, len(object.data))
	want := sha256.Sum256(object.data)
	if sha256.Sum256(whole) != want {
		t.Fatalf("%s: SHA-256 differs from %x", object.key, want)
	}
	offset := len(object.data) / 3
	tail := readObject(t, object.key, func(ctx context.Context) (io.ReadCloser, error) {
		return store.OpenRange(ctx, object.key, int64(offset))
	}, len(object.data)-offset)
	if !bytes.Equal(tail, object.data[offset:]) {
		t.Fatalf("%s: Range from %d returned different bytes", object.key, offset)
	}
	t.Logf("%s: SHA-256 %x and Range from byte %d verified", object.key, want, offset)
}

func readObject(t *testing.T, key string, open func(context.Context) (io.ReadCloser, error), size int) []byte {
	t.Helper()
	stream, err := open(t.Context())
	if err != nil {
		t.Fatalf("%s: %v", key, err)
	}
	defer func() { _ = stream.Close() }()
	data, err := io.ReadAll(io.LimitReader(stream, int64(size)+1))
	if err != nil {
		t.Fatalf("%s: %v", key, err)
	}
	return data
}

func expectAbsent(t *testing.T, store *SeaweedFSStore, object fixtureObject) {
	t.Helper()
	stream, err := store.Open(t.Context(), object.key)
	if err == nil {
		_ = stream.Close()
	}
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("%s: expected absent, got %v", object.key, err)
	}
}
