package storage

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

var errFilerIdentity = errors.New("filer presented a certificate without the configured DNS SAN")

// FilerTLS pins the Filer's identity independently of the dialled address.
//
// The internal CA is name-constrained to nic-labs.com, so it cannot issue a
// certificate for a cluster Service name (*.svc). The client therefore dials
// the Service from SEAWEEDFS_FILER_URL and verifies the chain against CAFile
// only, requiring ServerName as an exact DNS SAN of the leaf. Both values come
// from operator configuration, never from a request.
type FilerTLS struct {
	// ServerName is the exact DNS SAN the Filer leaf must carry.
	ServerName string
	// CAFile is the PEM bundle that is the only trust anchor for the Filer.
	CAFile string
}

// NewPinnedSeaweedFSStore is the protected store with the Filer identity pinned
// by FilerTLS. Any missing or malformed piece fails construction.
func NewPinnedSeaweedFSStore(endpoint string, timeout time.Duration, directory string, writes bool, identity FilerTLS) (*SeaweedFSStore, error) {
	options, err := identity.clientConfig()
	if err != nil {
		return nil, err
	}
	store, err := NewProtectedSeaweedFSStore(endpoint, timeout, directory, writes)
	if err != nil {
		return nil, err
	}
	store.client.Transport = &http.Transport{MaxResponseHeaderBytes: 8192, TLSClientConfig: options}
	return store, nil
}

func (f FilerTLS) clientConfig() (*tls.Config, error) {
	if !validFilerServerName(f.ServerName) {
		return nil, fmt.Errorf("%w: invalid Filer TLS server name", domain.ErrDependenciesUnavailable)
	}
	bundle, err := os.ReadFile(f.CAFile)
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(bundle) {
		return nil, fmt.Errorf("%w: unusable Filer CA bundle", domain.ErrDependenciesUnavailable)
	}
	name := f.ServerName
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		RootCAs:    roots,
		ServerName: name,
		// Go's hostname check also accepts a wildcard SAN; the Filer identity
		// is one exact name, as for the Guardian.
		VerifyConnection: func(state tls.ConnectionState) error {
			if len(state.VerifiedChains) == 0 || !slices.Contains(state.PeerCertificates[0].DNSNames, name) {
				return errFilerIdentity
			}
			return nil
		},
	}, nil
}

// validFilerServerName is guardiantls.validPeer's rule: one DNS name, no
// wildcard, IP, port, path or whitespace.
func validFilerServerName(name string) bool {
	return name != "" && !strings.ContainsAny(name, "*/: \r\n\t") && net.ParseIP(name) == nil
}
