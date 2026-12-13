package guardiantls_test

import (
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/guardiantest"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
	"github.com/nicrepository/nchat/services/file-service/internal/scanner"
)

func TestGuardianRejectsUntrustedTLS(t *testing.T) {
	root := guardiantest.NewIssuer(t)
	other := guardiantest.NewIssuer(t)
	valid := time.Now().Add(30 * time.Minute)
	expired := time.Now().Add(-time.Minute)
	server := root.Identity(t, guardiantest.ServerDNS, guardiantest.ClientDNS, x509.ExtKeyUsageServerAuth, valid)
	client := root.Identity(t, guardiantest.ClientDNS, guardiantest.ServerDNS, x509.ExtKeyUsageClientAuth, valid)
	for _, test := range []struct {
		name           string
		server, client guardiantls.Identity
	}{
		{"unknown server CA", other.Identity(t, guardiantest.ServerDNS, guardiantest.ClientDNS, x509.ExtKeyUsageServerAuth, valid), client},
		{"wrong server SAN", root.Identity(t, "wrong.test", guardiantest.ClientDNS, x509.ExtKeyUsageServerAuth, valid), client},
		{"wildcard server SAN", root.Identity(t, "*.test", guardiantest.ClientDNS, x509.ExtKeyUsageServerAuth, valid), client},
		{"expired server", root.Identity(t, guardiantest.ServerDNS, guardiantest.ClientDNS, x509.ExtKeyUsageServerAuth, expired), client},
		{"wrong client SAN", server, root.Identity(t, "wrong.test", guardiantest.ServerDNS, x509.ExtKeyUsageClientAuth, valid)},
		{"expired client", server, root.Identity(t, guardiantest.ClientDNS, guardiantest.ServerDNS, x509.ExtKeyUsageClientAuth, expired)},
		{"client certificate for server use only", server, root.Identity(t, guardiantest.ClientDNS, guardiantest.ServerDNS, x509.ExtKeyUsageServerAuth, valid)},
	} {
		t.Run(test.name, func(t *testing.T) { assertTLSRejection(t, test.server, test.client) })
	}
}

func assertTLSRejection(t *testing.T, server, client guardiantls.Identity) {
	t.Helper()
	var reached atomic.Bool
	endpoint := tlsGuardianTestServer(t, server, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Store(true)
		w.WriteHeader(http.StatusNoContent)
	}))
	assertScanTransportRejected(t, endpoint, client)
	if reached.Load() {
		t.Fatal("untrusted connection reached the Guardian handler")
	}
}

func TestGuardianDoesNotDowngradeToPlaintext(t *testing.T) {
	_, identity := guardiantest.Pair(t)
	var reached atomic.Bool
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Store(true)
		_, _ = io.WriteString(w, `{"result":"clean"}`)
	}))
	t.Cleanup(endpoint.Close)
	assertScanTransportRejected(t, endpoint, identity)
	if reached.Load() {
		t.Fatal("scanner downgraded to plaintext")
	}
}

func assertScanTransportRejected(t *testing.T, endpoint *httptest.Server, identity guardiantls.Identity) {
	t.Helper()
	client, err := scanner.NewGuarded(endpoint.Listener.Addr().String(), time.Second, time.Hour, identity)
	if err != nil {
		t.Fatal(err)
	}
	verdict, _, err := client.ScanWithEvidence(t.Context(), strings.NewReader("isolated test request"))
	if err == nil || verdict == scanner.VerdictClean {
		t.Fatal("untrusted transport returned an approval")
	}
}

func TestGuardianRequiresClientCertificate(t *testing.T) {
	server, identity := guardiantest.Pair(t)
	endpoint := tlsGuardianTestServer(t, server, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("unauthenticated client reached Guardian")
	}))
	options, err := identity.Client()
	if err != nil {
		t.Fatal(err)
	}
	options.Certificates = nil
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: options}, Timeout: time.Second}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, endpoint.URL+"/readyz", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatal("Guardian accepted a connection without client identity")
	}
}

func TestGuardianRefusesIncompleteOrIncoherentCredentials(t *testing.T) {
	_, identity := guardiantest.Pair(t)
	assertBadIdentity(t, guardiantls.Identity{})
	assertBadIdentity(t, guardiantls.Identity{Directory: identity.Directory, PeerDNS: "*.test"})
	assertBadIdentity(t, guardiantls.Identity{Directory: filepath.Join(identity.Directory, "missing"), PeerDNS: identity.PeerDNS})
	for _, name := range []string{"ca.crt", "tls.crt", "tls.key"} {
		t.Run(name, func(t *testing.T) { assertDamagedIdentity(t, name) })
	}
}

func assertDamagedIdentity(t *testing.T, name string) {
	t.Helper()
	_, identity := guardiantest.Pair(t)
	path := filepath.Join(identity.Directory, name)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	assertBadIdentity(t, identity)
	if err := os.WriteFile(path, []byte("incoherent fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	assertBadIdentity(t, identity)
}

func assertBadIdentity(t *testing.T, identity guardiantls.Identity) {
	t.Helper()
	if _, err := scanner.NewGuarded("127.0.0.1:3310", time.Second, time.Hour, identity); err == nil {
		t.Error("client accepted invalid credentials")
	}
	if _, err := identity.Server(); err == nil {
		t.Error("listener accepted invalid credentials")
	}
}

func TestGuardianAcceptsRotatedIdentityOnRestart(t *testing.T) {
	original, client := guardiantest.Pair(t)
	rotated, rotatedClient := guardiantest.Pair(t)
	assertTLSRejection(t, rotated, client)
	assertTrustedPeer(t, original, client)
	assertTrustedPeer(t, rotated, rotatedClient)
}

func assertTrustedPeer(t *testing.T, server, identity guardiantls.Identity) {
	t.Helper()
	var reached atomic.Bool
	endpoint := tlsGuardianTestServer(t, server, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/scan" || r.TLS.Version != tls.VersionTLS13 {
			t.Error("unexpected scan protocol")
		}
		_, _ = io.Copy(io.Discard, r.Body)
		reached.Store(true)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	assertScanTransportRejected(t, endpoint, identity)
	if !reached.Load() {
		t.Fatal("mutually authenticated request never reached Guardian")
	}
}

func tlsGuardianTestServer(t *testing.T, identity guardiantls.Identity, handler http.Handler) *httptest.Server {
	t.Helper()
	options, err := identity.Server()
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(handler)
	server.TLS = options
	server.StartTLS()
	t.Cleanup(server.Close)
	return server
}

func TestAuthenticatedGuardianRequiresAddressAndFreshness(t *testing.T) {
	_, identity := guardiantest.Pair(t)
	for _, test := range []struct {
		address      string
		timeout, age time.Duration
	}{
		{"missing-port", time.Second, time.Hour},
		{"127.0.0.1:3310", 0, time.Hour},
		{"127.0.0.1:3310", time.Second, 0},
	} {
		if _, err := scanner.NewGuarded(test.address, test.timeout, test.age, identity); err == nil {
			t.Errorf("accepted invalid scanner settings: %+v", test)
		}
	}
}

func TestLiteralLoopback(t *testing.T) {
	for address, want := range map[string]bool{
		"127.0.0.1:3310": true, "[::1]:3310": true, "localhost:3310": false,
		":3310": false, "0.0.0.0:3310": false, "bad": false,
	} {
		if guardiantls.Loopback(address) != want {
			t.Errorf("loopback(%q) should be %v", address, want)
		}
	}
}
