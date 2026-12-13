// clamav-signatures is an isolated signature publisher or immutable scan guardian.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httpserver"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
	"github.com/nicrepository/nchat/services/file-service/internal/scanreceipt"
	"github.com/nicrepository/nchat/services/file-service/internal/signatureguard"
	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

func main() {
	err := run()
	if errors.Is(err, signatureguard.ErrGenerationChanged) {
		_, _ = fmt.Fprintln(os.Stdout, "ClamAV generation changed; controlled restart requested")
		return
	}
	if errors.Is(err, context.Canceled) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "ClamAV signature lifecycle failed; approvals remain closed")
		os.Exit(1)
	}
	_, _ = fmt.Fprintln(os.Stdout, "ClamAV signature lifecycle completed")
}

func run() error {
	mode := flag.String("mode", "", "update, register, serve or rollback")
	root := flag.String("store", "/signatures", "generation store")
	ack := flag.String("ack", "", "consumer acknowledgement mount")
	registrations := flag.String("registrations", "/registrations", "registrar-owned attestation mount")
	config := flag.String("clamd-config", "/etc/clamav/clamd.conf", "versioned scan limits")
	mirror := flag.String("mirror", "", "approved private HTTPS CVD-only mirror")
	listen := flag.String("listen", ":3310", "internal guardian endpoint")
	maxAge := flag.Duration("max-age", 0, "human-approved maximum daily CVD age; required")
	probePort := flag.Int("probe-port", 3311, "Pod loopback health port")
	probePath := flag.String("probe-path", "/readyz", "local health check path")
	syntheticApproved := flag.Bool("isolated-synthetic-approved", false, "explicitly approved isolated EICAR activation")
	flag.Parse()
	if *mode == "probe" {
		return httpserver.CheckLocalProbe(*probePort, *probePath)
	}
	if *mode == "install" {
		return install()
	}
	if !approvedAge(*maxAge) {
		return signatures.ErrUntrusted
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	store := signatures.Store{Root: *root, AckRoot: *ack}
	switch *mode {
	case "serve":
		if store.AckRoot == "" {
			store.AckRoot = "/ack"
		}
		if *syntheticApproved {
			return signatureguard.Serve(ctx, store, *config, *listen, *maxAge)
		}
		return serveWithReceipts(ctx, store, *config, *listen, *maxAge, *probePort)
	case "rollback":
		return store.Rollback(ctx, time.Now().UTC(), *maxAge)
	case "update":
		return update(ctx, store, *mirror, *maxAge)
	case "register":
		return register(ctx, store, *registrations, *maxAge)
	default:
		return signatures.ErrUntrusted
	}
}

func approvedAge(age time.Duration) bool { return age > 0 && age <= 365*24*time.Hour }

func serveWithReceipts(ctx context.Context, store signatures.Store, config, listen string, age time.Duration, probePort int) error {
	signer, err := loadReceiptSigner()
	if err != nil {
		return err
	}
	endpoint := signatureguard.ReceiptEndpoint{
		Address:   listen,
		ProbePort: probePort,
		Identity: guardiantls.Identity{
			Directory: os.Getenv("CLAMAV_GUARDIAN_TLS_DIR"),
			PeerDNS:   os.Getenv("CLAMAV_GUARDIAN_TLS_PEER_DNS"),
		},
		Signer: signer,
	}
	return signatureguard.ServeWithReceipts(ctx, store, config, age, endpoint)
}

func loadReceiptSigner() (*scanreceipt.Signer, error) {
	epoch, err := strconv.Atoi(os.Getenv("CLAMAV_RECEIPT_EPOCH"))
	if err != nil {
		return nil, scanreceipt.ErrReceipt
	}
	directory := os.Getenv("CLAMAV_RECEIPT_KEY_DIR")
	if directory == "" {
		return nil, scanreceipt.ErrReceipt
	}
	mount, err := os.OpenRoot(directory)
	if err != nil {
		return nil, scanreceipt.ErrReceipt
	}
	defer func() { _ = mount.Close() }()
	source, err := mount.Open("key")
	if err != nil {
		return nil, scanreceipt.ErrReceipt
	}
	defer func() { _ = source.Close() }()
	key, err := io.ReadAll(io.LimitReader(source, 33))
	if err != nil {
		return nil, scanreceipt.ErrReceipt
	}
	return scanreceipt.NewSigner(os.Getenv("CLAMAV_RECEIPT_KID"), key, epoch)
}

func update(ctx context.Context, store signatures.Store, mirror string, age time.Duration) error {
	if !validMirror(mirror) {
		return signatures.ErrUntrusted
	}
	dir, err := os.MkdirTemp("/tmp", "freshclam-config-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	config := filepath.Join(dir, "freshclam.conf")
	contents := "DatabaseOwner clamav\nPrivateMirror " + mirror + "\nScriptedUpdates no\nTestDatabases yes\nBytecode yes\nMaxAttempts 2\nConnectTimeout 10\nReceiveTimeout 60\n"
	if err = os.WriteFile(config, []byte(contents), 0600); err != nil {
		return err
	}
	updateCtx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	// The registrar runs every 5 minutes; two chances fit inside the 20 minute job.
	store.RegistrationWait = 10 * time.Minute
	return store.Update(updateCtx, config, time.Now().UTC(), age)
}

// install is the binary-only init container; the official runtime mounts tools read-only.
func install() error {
	source, err := os.Open("/proc/self/exe")
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	target, err := os.CreateTemp("/tools", ".install-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(target.Name()) }()
	_, copyErr := io.Copy(target, source)
	if copyErr != nil {
		_ = target.Close()
		return copyErr
	}
	if err = target.Chmod(0500); err != nil {
		_ = target.Close()
		return err
	}
	if err = target.Sync(); err != nil {
		_ = target.Close()
		return err
	}
	if err = target.Close(); err != nil {
		return err
	}
	return os.Rename(target.Name(), "/tools/clamav-signatures")
}

func validMirror(mirror string) bool {
	if !regexp.MustCompile(`^https://[A-Za-z0-9.-]+(?::443)?(?:/[A-Za-z0-9_/-]*)?$`).MatchString(mirror) {
		return false
	}
	target, err := url.Parse(mirror)
	if err != nil {
		return false
	}
	host := strings.ToLower(target.Hostname())
	return host != "clamav.net" && !strings.HasSuffix(host, ".clamav.net")
}
