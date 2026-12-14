// Package guardiantest generates ephemeral credentials for isolated Guardian tests.
package guardiantest

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
)

const ServerDNS = "guardian.test"
const ClientDNS = "file-worker.test"

type Issuer struct {
	cert *x509.Certificate
	key  ed25519.PrivateKey
	pem  []byte
}

func NewIssuer(t *testing.T) Issuer {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Guardian test root"},
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
	}
	key := newKey(t)
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	must(t, err)
	return Issuer{template, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

func (i Issuer) Identity(t *testing.T, dns, peer string, usage x509.ExtKeyUsage, expiry time.Time) guardiantls.Identity {
	t.Helper()
	key := newKey(t)
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	must(t, err)
	template := &x509.Certificate{
		SerialNumber: serial, DNSNames: []string{dns}, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{usage},
		NotBefore:   time.Now().Add(-time.Hour), NotAfter: expiry,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, i.cert, key.Public(), i.key)
	must(t, err)
	privateKey, err := x509.MarshalPKCS8PrivateKey(key)
	must(t, err)
	dir := t.TempDir()
	for name, contents := range map[string][]byte{
		"ca.crt":  i.pem,
		"tls.crt": pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		"tls.key": pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateKey}),
	} {
		must(t, os.WriteFile(filepath.Join(dir, name), contents, 0600))
	}
	return guardiantls.Identity{Directory: dir, PeerDNS: peer}
}

func Pair(t *testing.T) (server, client guardiantls.Identity) {
	t.Helper()
	i := NewIssuer(t)
	expiry := time.Now().Add(30 * time.Minute)
	return i.Identity(t, ServerDNS, ClientDNS, x509.ExtKeyUsageServerAuth, expiry),
		i.Identity(t, ClientDNS, ServerDNS, x509.ExtKeyUsageClientAuth, expiry)
}

func newKey(t *testing.T) ed25519.PrivateKey {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	return key
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func WaitReady(t *testing.T, ctx context.Context, address string, identity guardiantls.Identity) {
	t.Helper()
	options, err := identity.Client()
	must(t, err)
	transport := &http.Transport{TLSClientConfig: options}
	defer transport.CloseIdleConnections()
	client := &http.Client{Timeout: time.Second, Transport: transport}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+address+"/readyz", nil)
		must(t, err)
		response, err := client.Do(request)
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return
			}
		}
		select {
		case <-ctx.Done():
			t.Fatal("authenticated Guardian did not become ready")
		case <-tick.C:
		}
	}
}
