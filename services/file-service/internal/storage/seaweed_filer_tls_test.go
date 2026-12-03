package storage

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

const (
	devFilerName  = "seaweedfs.nchat-dev.k3s.nic-labs.com"
	prodFilerName = "seaweedfs.nchat-prod.k3s.nic-labs.com"
)

// disposableCA is generated per test and discarded; no key leaves the process.
type disposableCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	file string
}

// newDisposableCA mirrors the internal CA when constrained: critical name
// constraints DNS:nic-labs.com and IP:192.168.0.0/16, pathlen 0.
func newDisposableCA(t *testing.T, constrained bool) disposableCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "disposable test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	if constrained {
		template.PermittedDNSDomainsCritical = true
		template.PermittedDNSDomains = []string{"nic-labs.com"}
		template.PermittedIPRanges = []*net.IPNet{{IP: net.IPv4(192, 168, 0, 0).To4(), Mask: net.CIDRMask(16, 32)}}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "ca.crt")
	if err := os.WriteFile(file, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	return disposableCA{cert: cert, key: key, file: file}
}

func (ca disposableCA) leaf(t *testing.T, name string, notAfter time.Time) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: name},
		DNSNames:     []string{name},
		NotBefore:    time.Now().Add(-2 * time.Hour),
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// filerWithIdentity serves the given leaf on loopback and counts requests that
// carried a bearer token, so a test can prove nothing reached the handler.
func filerWithIdentity(t *testing.T, leaf tls.Certificate, maxVersion uint16) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var served atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			served.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{leaf}, MaxVersion: maxVersion}
	server.StartTLS()
	t.Cleanup(server.Close)
	return server, &served
}

func pinnedStore(t *testing.T, endpoint string, identity FilerTLS) (*SeaweedFSStore, error) {
	t.Helper()
	dir := t.TempDir()
	writeFixtureFilerKey(t, dir, "read.key")
	return NewPinnedSeaweedFSStore(endpoint, time.Second, dir, false, identity)
}

func TestPinnedFilerAcceptsOnlyTheConfiguredIdentity(t *testing.T) {
	ca := newDisposableCA(t, false)
	other := newDisposableCA(t, false)
	valid := time.Now().Add(time.Hour)
	for _, tc := range []struct {
		name   string
		leaf   tls.Certificate
		max    uint16
		accept bool
	}{
		{"valid SAN", ca.leaf(t, devFilerName, valid), 0, true},
		{"wrong SAN", ca.leaf(t, "other.nchat-dev.k3s.nic-labs.com", valid), 0, false},
		{"production identity to dev client", ca.leaf(t, prodFilerName, valid), 0, false},
		{"wildcard SAN is not an exact match", ca.leaf(t, "*.nchat-dev.k3s.nic-labs.com", valid), 0, false},
		{"wrong CA", other.leaf(t, devFilerName, valid), 0, false},
		{"expired certificate", ca.leaf(t, devFilerName, time.Now().Add(-time.Hour)), 0, false},
		{"below TLS 1.3", ca.leaf(t, devFilerName, valid), tls.VersionTLS12, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, served := filerWithIdentity(t, tc.leaf, tc.max)
			store, err := pinnedStore(t, server.URL, FilerTLS{ServerName: devFilerName, CAFile: ca.file})
			if err != nil {
				t.Fatal(err)
			}
			err = store.Ping(t.Context())
			if accepted := err == nil; accepted != tc.accept {
				t.Fatalf("handshake accepted=%v, want %v (%v)", accepted, tc.accept, err)
			}
			if got := served.Load(); (got > 0) != tc.accept {
				t.Fatalf("handler saw %d authenticated requests", got)
			}
		})
	}
}

func TestPinnedFilerRefusesPlaintextFallback(t *testing.T) {
	ca := newDisposableCA(t, false)
	var served atomic.Int32
	plain := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { served.Add(1) }))
	defer plain.Close()
	identity := FilerTLS{ServerName: devFilerName, CAFile: ca.file}
	if _, err := pinnedStore(t, plain.URL, identity); err == nil {
		t.Fatal("cleartext Filer URL accepted")
	}
	store, err := pinnedStore(t, "https://"+plain.Listener.Addr().String(), identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Ping(t.Context()); err == nil {
		t.Fatal("plaintext server accepted as TLS")
	}
	if served.Load() != 0 {
		t.Fatal("a request reached the plaintext server")
	}
}

func TestPinnedFilerConfigurationFailsClosed(t *testing.T) {
	ca := newDisposableCA(t, false)
	garbage := filepath.Join(t.TempDir(), "garbage.crt")
	if err := os.WriteFile(garbage, []byte("not a certificate"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		identity FilerTLS
	}{
		{"missing server name", FilerTLS{CAFile: ca.file}},
		{"missing CA bundle", FilerTLS{ServerName: devFilerName}},
		{"absent CA file", FilerTLS{ServerName: devFilerName, CAFile: "/no/such/ca.crt"}},
		{"CA file without certificates", FilerTLS{ServerName: devFilerName, CAFile: garbage}},
		{"wildcard name", FilerTLS{ServerName: "*.nchat-dev.k3s.nic-labs.com", CAFile: ca.file}},
		{"IP literal", FilerTLS{ServerName: "192.168.61.20", CAFile: ca.file}},
		{"name with port", FilerTLS{ServerName: devFilerName + ":8888", CAFile: ca.file}},
		{"name with path", FilerTLS{ServerName: devFilerName + "/x", CAFile: ca.file}},
		{"name with space", FilerTLS{ServerName: "seaweedfs nchat", CAFile: ca.file}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := pinnedStore(t, "https://seaweedfs.nchat-dev.svc:8888", tc.identity); err == nil {
				t.Fatal("incomplete Filer TLS identity accepted")
			}
		})
	}
}

func TestPinnedFilerHonoursTheInternalCANameConstraints(t *testing.T) {
	ca := newDisposableCA(t, true)
	valid := time.Now().Add(time.Hour)
	for _, tc := range []struct {
		name   string
		accept bool
	}{
		{devFilerName, true},
		{"seaweedfs.nchat-dev.svc", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			leaf := ca.leaf(t, tc.name, valid)
			server, _ := filerWithIdentity(t, leaf, 0)
			store, err := pinnedStore(t, server.URL, FilerTLS{ServerName: tc.name, CAFile: ca.file})
			if err != nil {
				t.Fatal(err)
			}
			if accepted := store.Ping(t.Context()) == nil; accepted != tc.accept {
				t.Fatalf("constrained chain accepted=%v, want %v", accepted, tc.accept)
			}
			assertConstraintVerdict(t, ca, leaf, tc.name, tc.accept)
		})
	}
}

// assertConstraintVerdict proves the rejection comes from the CA's name
// constraints in Go's own verifier, not from a SAN mismatch.
func assertConstraintVerdict(t *testing.T, ca disposableCA, leaf tls.Certificate, name string, accept bool) {
	t.Helper()
	parsed, err := x509.ParseCertificate(leaf.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	_, err = parsed.Verify(x509.VerifyOptions{Roots: roots, DNSName: name})
	var invalid x509.CertificateInvalidError
	if accept != (err == nil) || (!accept && (!errors.As(err, &invalid) || invalid.Reason != x509.CANotAuthorizedForThisName)) {
		t.Fatalf("x509 verdict for %s: %v", name, err)
	}
}

// Go calls VerifyConnection only after chain verification; an empty chain must
// still be refused if that ever changes.
func TestPinnedFilerRefusesAnUnverifiedConnection(t *testing.T) {
	ca := newDisposableCA(t, false)
	options, err := FilerTLS{ServerName: devFilerName, CAFile: ca.file}.clientConfig()
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(ca.leaf(t, devFilerName, time.Now().Add(time.Hour)).Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if options.VerifyConnection(tls.ConnectionState{PeerCertificates: []*x509.Certificate{leaf}}) == nil {
		t.Fatal("connection without a verified chain accepted")
	}
}
