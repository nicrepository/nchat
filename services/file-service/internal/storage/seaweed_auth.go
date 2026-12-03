package storage

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

type filerSigningKeys struct {
	read  []byte
	write []byte
}

// NewProtectedSeaweedFSStore uses the filer's separate JWT signing domains.
// Scanner workloads mount only read.key. TLS keeps bearer tokens private.
//
// It verifies the URL host against the process roots. Deployed workloads use
// NewPinnedSeaweedFSStore; this form remains for the efficacy harness until it
// migrates (#1244).
func NewProtectedSeaweedFSStore(endpoint string, timeout time.Duration, directory string, writes bool) (*SeaweedFSStore, error) {
	store, err := NewSeaweedFSStore(endpoint, timeout)
	if err != nil || store.endpoint.Scheme != "https" {
		return nil, domain.ErrDependenciesUnavailable
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, domain.ErrDependenciesUnavailable
	}
	defer func() { _ = root.Close() }()
	read, err := readFilerKey(root, "read.key")
	if err != nil {
		return nil, err
	}
	store.keys = &filerSigningKeys{read: read}
	if writes {
		write, err := readFilerKey(root, "write.key")
		if err != nil || bytes.Equal(read, write) {
			return nil, domain.ErrDependenciesUnavailable
		}
		store.keys.write = write
	}
	store.client.Transport = &http.Transport{MaxResponseHeaderBytes: 8192}
	return store, nil
}

func readFilerKey(root *os.Root, name string) ([]byte, error) {
	stream, err := root.Open(name)
	if err != nil {
		return nil, domain.ErrDependenciesUnavailable
	}
	defer func() { _ = stream.Close() }()
	key, err := io.ReadAll(io.LimitReader(stream, 130))
	key = bytes.TrimSpace(key)
	if err != nil || len(key) < 32 || len(key) > 128 {
		return nil, domain.ErrDependenciesUnavailable
	}
	return key, nil
}

func (s *SeaweedFSStore) request(req *http.Request) (*http.Response, error) {
	if s.keys != nil {
		key := s.keys.write
		if req.Method == http.MethodGet || req.Method == http.MethodHead {
			key = s.keys.read
		}
		if len(key) == 0 {
			return nil, domain.ErrDependenciesUnavailable
		}
		claims := jwt.RegisteredClaims{ExpiresAt: jwt.NewNumericDate(time.Now().Add(30 * time.Second))}
		token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(key)
		if err != nil {
			return nil, domain.ErrDependenciesUnavailable
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	return s.client.Do(req)
}
