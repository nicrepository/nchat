// Package guardiantls loads provisioned workload identities for the Guardian.
package guardiantls

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"os"
	"slices"
	"strings"
)

var ErrIdentity = errors.New("guardian TLS identity unavailable or untrusted")

type Identity struct {
	Directory string
	PeerDNS   string
}

func (i Identity) Client() (*tls.Config, error) {
	options, roots, err := i.load()
	if err != nil {
		return nil, err
	}
	options.RootCAs = roots
	options.ServerName = i.PeerDNS
	return options, nil
}

func (i Identity) Server() (*tls.Config, error) {
	options, roots, err := i.load()
	if err != nil {
		return nil, err
	}
	options.ClientCAs = roots
	options.ClientAuth = tls.RequireAndVerifyClientCert
	options.SessionTicketsDisabled = true
	return options, nil
}

func (i Identity) load() (*tls.Config, *x509.CertPool, error) {
	if i.Directory == "" || !validPeer(i.PeerDNS) {
		return nil, nil, ErrIdentity
	}
	mount, err := os.OpenRoot(i.Directory)
	if err != nil {
		return nil, nil, ErrIdentity
	}
	defer func() { _ = mount.Close() }()
	certificate, err := readIdentity(mount)
	if err != nil {
		return nil, nil, err
	}
	bundle, err := mount.ReadFile("ca.crt")
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(bundle) {
		return nil, nil, ErrIdentity
	}
	return &tls.Config{
		MinVersion:       tls.VersionTLS13,
		Certificates:     []tls.Certificate{certificate},
		VerifyConnection: i.verifyPeer,
	}, roots, nil
}

func readIdentity(mount *os.Root) (tls.Certificate, error) {
	chain, err := mount.ReadFile("tls.crt")
	if err != nil {
		return tls.Certificate{}, ErrIdentity
	}
	key, err := mount.ReadFile("tls.key")
	if err != nil {
		return tls.Certificate{}, ErrIdentity
	}
	certificate, err := tls.X509KeyPair(chain, key)
	if err != nil {
		return tls.Certificate{}, ErrIdentity
	}
	return certificate, nil
}

func (i Identity) verifyPeer(state tls.ConnectionState) error {
	if len(state.VerifiedChains) == 0 || !slices.Contains(state.PeerCertificates[0].DNSNames, i.PeerDNS) {
		return ErrIdentity
	}
	return nil
}

func validPeer(name string) bool {
	return name != "" && !strings.ContainsAny(name, "*/: \r\n\t") && net.ParseIP(name) == nil
}

// Loopback accepts only literal loopback addresses, independent of DNS.
func Loopback(address string) bool {
	host, _, err := net.SplitHostPort(address)
	return err == nil && net.ParseIP(host).IsLoopback()
}
