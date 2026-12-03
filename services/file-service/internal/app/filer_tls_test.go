package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/config"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantest"
)

// The protected store is only ever built from the operator's Filer identity:
// the URL host is what is dialled, the configured name is what is verified.
func TestProtectedObjectsAreWiredWithTheFilerTLSIdentity(t *testing.T) {
	server, _ := guardiantest.Pair(t)
	keys := t.TempDir()
	for name, fill := range map[string]string{"read.key": "r", "write.key": "w"} {
		if err := os.WriteFile(filepath.Join(keys, name), []byte(strings.Repeat(fill, 32)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cfg := config.Config{
		SeaweedFSFilerURL:           "https://seaweedfs.nchat-dev.svc:8888",
		SeaweedFSFilerAuthDir:       keys,
		SeaweedFSTimeoutSeconds:     5,
		SeaweedFSFilerTLSServerName: "seaweedfs.nchat-dev.k3s.nic-labs.com",
		SeaweedFSFilerCAFile:        filepath.Join(server.Directory, "ca.crt"),
	}
	if _, err := attachmentObjects(cfg, true); err != nil {
		t.Fatal(err)
	}
	cfg.SeaweedFSFilerTLSServerName = ""
	if _, err := attachmentObjects(cfg, true); err == nil {
		t.Fatal("protected store wired without a Filer TLS server name")
	}
}
