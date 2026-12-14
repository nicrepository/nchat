package storage

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func TestProtectedFilerClientSignsOnlyWithItsConfiguredDomain(t *testing.T) {
	dir := t.TempDir()
	read := writeFixtureFilerKey(t, dir, "read.key")
	write := writeFixtureFilerKey(t, dir, "write.key")
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := write
		if r.Method == http.MethodGet {
			key = read
		}
		proof := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		_, err := jwt.Parse(proof, func(*jwt.Token) (any, error) { return key, nil }, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
		if err != nil {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	testReadOnlyFiler(t, server, dir)
	writer, err := NewProtectedSeaweedFSStore(server.URL, time.Second, dir, true)
	if err != nil {
		t.Fatal(err)
	}
	writer.client.Transport = server.Client().Transport
	if _, err := writer.Put(t.Context(), "nchat/test", strings.NewReader("fixture")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Delete(t.Context(), "nchat/test"); err != nil {
		t.Fatal(err)
	}
	if _, err := NewProtectedSeaweedFSStore("http://filer:8888", time.Second, dir, false); err == nil {
		t.Fatal("cleartext storage accepted")
	}
}

func testReadOnlyFiler(t *testing.T, server *httptest.Server, dir string) {
	t.Helper()
	scanner, err := NewProtectedSeaweedFSStore(server.URL, time.Second, dir, false)
	if err != nil {
		t.Fatal(err)
	}
	scanner.client.Transport = server.Client().Transport
	if err := scanner.Ping(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := scanner.Put(t.Context(), "nchat/test", strings.NewReader("fixture")); err == nil {
		t.Fatal("scanner sent a write")
	}
	if err := scanner.Delete(t.Context(), "nchat/test"); err == nil {
		t.Fatal("scanner sent a delete")
	}
}

func writeFixtureFilerKey(t *testing.T, dir, name string) []byte {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		t.Fatal(err)
	}
	data := []byte(hex.EncodeToString(raw))
	if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
		t.Fatal(err)
	}
	return data
}

func TestFilerKeyMountRejectsIncompleteOrReusedCredentials(t *testing.T) {
	dir := t.TempDir()
	if _, err := NewProtectedSeaweedFSStore("https://filer:8888", time.Second, dir, false); err == nil {
		t.Fatal("missing reader credential accepted")
	}
	key := writeFixtureFilerKey(t, dir, "read.key")
	if err := os.WriteFile(filepath.Join(dir, "write.key"), key, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewProtectedSeaweedFSStore("https://filer:8888", time.Second, dir, true); err == nil {
		t.Fatal("shared read/write credential accepted")
	}
	if _, err := NewProtectedSeaweedFSStore("https://filer:8888", time.Second, "/no/filer-mount", true); err == nil {
		t.Fatal("missing mount accepted")
	}
}
