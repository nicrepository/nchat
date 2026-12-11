package httpapi_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nicrepository/nchat/libs/go/platform/httpserver"
	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantest"
	httpapi "github.com/nicrepository/nchat/services/file-service/internal/http"
	"github.com/nicrepository/nchat/services/file-service/internal/preview"
	"github.com/nicrepository/nchat/services/file-service/internal/scanner"
	"github.com/nicrepository/nchat/services/file-service/internal/scanreceipt"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
	"github.com/nicrepository/nchat/services/file-service/internal/signatureguard"
	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
	"github.com/nicrepository/nchat/services/file-service/internal/storage"
)

// Real crypto, format, Guardian/clamd, PostgreSQL authorization/runtime grants,
// B+C gates and HTTP delivery. The receipt suite uses a real Filer and the
// verifier boot mode; the legacy suite keeps its storage fixture.
type lostEfficacyEvent struct {
	pool    *pgxpool.Pool
	calls   int
	t       *testing.T
	failure error
}

func (p *lostEfficacyEvent) PublishAttachmentStatus(ctx context.Context, c service.AttachmentStatusChange) error {
	var status string
	efficacyOK(p.t, p.pool.QueryRow(ctx, "SELECT status FROM files.attachments WHERE id=$1", c.AttachmentID).Scan(&status))
	if status != string(c.Status) {
		p.t.Fatal("event before authorized commit")
	}
	p.calls++
	return p.failure
}

func TestIsolatedMalwareEfficacyHTTP(t *testing.T) {
	if os.Getenv("NCHAT_D_EFFICACY_TEST") != "owned-network-none" {
		t.Skip("requires scripts/testing/clamav-efficacy-isolated.sh")
	}
	t.Setenv("PROMETHEUS_METRICS_ENABLED", "true")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	pool := efficacyPool(t, ctx, "nchat_app")
	seedEfficacyDestinations(t, ctx, pool)
	malware := efficacyGuardian(t, ctx, nil)
	for _, destination := range []struct {
		name   string
		target domain.Destination
	}{
		{"channel", domain.Destination{Kind: domain.DestinationKindChannel, ID: testChannelID}},
		{"direct", domain.Destination{Kind: domain.DestinationKindDM, ID: testDMID}},
		{"group", domain.Destination{Kind: domain.DestinationKindDM, ID: efficacyGroupID}},
	} {
		for _, tc := range []struct {
			name, body string
			clean      bool
		}{
			{"benign", "NChat synthetic benign original, preserved byte for byte.\n", true},
			{"eicar", signatureguard.SyntheticPayload, false},
		} {
			t.Run(destination.name+"/"+tc.name, func(t *testing.T) {
				input := service.UploadInput{Filename: "synthetic.txt", DeclaredMIME: "text/plain", Content: strings.NewReader(tc.body)}
				f, worker, metrics, publisher := newEfficacyFixture(t, ctx, pool, malware, input, destination.target)
				assertEfficacyBlocked(t, f)
				// Prove quarantine storage is ciphertext, not the original bytes.
				f.objects.mu.Lock()
				cipher := append([]byte(nil), f.objects.objects[f.store.pending.StorageObjectKey]...)
				f.objects.mu.Unlock()
				if bytes.Contains(cipher, []byte(tc.body)) {
					t.Fatal("plaintext stored")
				}
				n, err := worker.ProcessDue(ctx)
				efficacyOK(t, err)
				if n != 1 {
					t.Fatal("no real scan executed")
				}
				var status string
				efficacyOK(t, pool.QueryRow(ctx, "SELECT status FROM files.attachments WHERE id=$1", f.store.attachmentID()).Scan(&status))
				if tc.clean {
					if status != "clean" {
						t.Fatal("benign not approved")
					}
					downloaded := f.get(t, "/content", nil)
					if downloaded.Code != 200 || !bytes.Equal(downloaded.Body.Bytes(), []byte(tc.body)) || sha256.Sum256(downloaded.Body.Bytes()) != sha256.Sum256([]byte(tc.body)) {
						t.Fatal("original download changed")
					}
					requireScanSamples(t, scrapeScanMetrics(metrics), `nchat_file_malware_scans_total{result="clean"} 1`, `nchat_file_malware_scan_finalized_to_verdict_seconds_count{result="clean"} 1`)
				} else {
					if status != "rejected" {
						t.Fatal("EICAR not rejected by real engine")
					}
					assertEfficacyBlocked(t, f)
					body := scrapeScanMetrics(metrics)
					requireScanSamples(t, body, `nchat_file_malware_scans_total{result="infected"} 1`)
					requireScanSamples(t, body, `nchat_file_malware_scans_total{result="clean"} 0`)
				}
				// Lost event cannot undo commit; authorized refetch observes durable state.
				metadata := f.get(t, "", nil)
				if metadata.Code != http.StatusOK || !bytes.Contains(metadata.Body.Bytes(), []byte(`"status":"`+status+`"`)) {
					t.Fatal("refetch after lost event did not reconcile")
				}
				if publisher.calls != 1 {
					t.Fatal("missing post-commit publication attempt")
				}
				requireScanSamples(t, scrapeScanMetrics(metrics), `nchat_file_malware_scan_publications_total{result="error"} 1`)
			})
		}
	}
	t.Run("clean AV cannot override structural policy", func(t *testing.T) {
		body := `{"synthetic":true}`
		verdict, err := malware.Scan(ctx, strings.NewReader(body))
		efficacyOK(t, err)
		if verdict != scanner.VerdictClean {
			t.Fatal("synthetic JSON was not clean under real ClamAV")
		}
		input := service.UploadInput{Filename: "synthetic.json", DeclaredMIME: "application/json", Content: strings.NewReader(body)}
		f, worker, metrics, publisher := newEfficacyFixture(t, ctx, pool, malware, input, domain.Destination{Kind: domain.DestinationKindChannel, ID: testChannelID})
		// Upload permits Data; worker deliberately revalidates with Data disabled.
		assertEfficacyBlocked(t, f)
		n, err := worker.ProcessDue(ctx)
		efficacyOK(t, err)
		if n != 1 || publisher.calls != 1 {
			t.Fatal("missing persisted policy decision")
		}
		assertEfficacyBlocked(t, f)
		requireScanSamples(t, scrapeScanMetrics(metrics), `nchat_file_malware_scans_total{result="policy_rejected"} 1`, `nchat_file_malware_scans_total{result="clean"} 0`)
		metadata := f.get(t, "", nil)
		if metadata.Code != http.StatusOK || !bytes.Contains(metadata.Body.Bytes(), []byte(`"status":"rejected"`)) {
			t.Fatal("clean AV overrode disabled structural profile")
		}
	})
	t.Run("native originals and ranges", func(t *testing.T) {
		testStructuralNativeRoundTrips(t, ctx, pool, malware)
	})
	if os.Getenv("NCHAT_D_BENCHMARK") == "true" {
		runEfficacyBenchmark(t, ctx, pool, malware)
	}

}

func newEfficacyFixture(t *testing.T, ctx context.Context, pool *pgxpool.Pool, malware scanner.Scanner, input service.UploadInput, destination domain.Destination) (*gateFixture, *service.MalwareScanService, *observability.Metrics, *lostEfficacyEvent) {
	t.Helper()
	return newEfficacyFixtureWithRoles(t, ctx, pool, nil, malware, input, destination)
}

type efficacyReceiptPath struct {
	scannerDB *pgxpool.Pool
	verifier  *storage.ReceiptClient
	reader    *storage.SeaweedFSStore
	writer    *storage.SeaweedFSStore
}

func newEfficacyFixtureWithRoles(t *testing.T, ctx context.Context, pool *pgxpool.Pool, receipts *efficacyReceiptPath, malware scanner.Scanner, input service.UploadInput, destination domain.Destination) (*gateFixture, *service.MalwareScanService, *observability.Metrics, *lostEfficacyEvent) {
	t.Helper()
	keys, err := crypto.NewKeyring(gateKeyID, base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, crypto.KeySize)), "")
	efficacyOK(t, err)
	locks, ok := storage.LockConnPoolFrom(pool)
	if !ok {
		t.Fatal("no fence pool")
	}
	db := storage.NewFencedAttachmentStore(pool, storage.NewPGXAttachmentFence(locks, pool, nil))
	objects := newGateObjects()
	if receipts != nil {
		db.SetScanReceiptsRequired(true)
		objects.backend = receipts.writer
	}
	metrics := observability.NewMetrics(observability.LoadConfig("file-service"))
	a := httpapi.NewAttachmentMetrics(metrics)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	attachments := service.NewAttachmentService(storage.NewPGXDestinationAuthorizer(pool), db, objects, keys, domain.DefaultMaxUploadBytes, true, a, logger)
	profiles := filepolicy.Profiles{Data: true, Office: true, Archives: true}
	attachments.SetFormatProfiles(profiles)
	var router http.Handler
	var view service.AttachmentView
	if receipts == nil {
		router = newTestRouter(t, attachments, enabledConfig())
		view = legacyEfficacyUpload(t, ctx, attachments, destination, input)
	} else {
		router = httpapi.NewRouter(enabledConfig(), logger, httpapi.RouterDependencies{
			TokenValidator: staticValidator{token: testToken},
			Attachments:    attachments,
			Admission:      storage.NewPGXUploadAdmission(locks, storage.UploadAdmissionLimits{Global: 4, PerUser: 4}, logger),
		})
		view = efficacyHTTPUpload(t, ctx, router, destination, input)
	}
	if view.Status != "pending_scan" {
		t.Fatal("upload skipped quarantine")
	}
	metadata := &gateStore{}
	metadata.pending.ID = view.ID
	efficacyOK(t, pool.QueryRow(ctx, "SELECT storage_object_key FROM files.attachments WHERE id=$1", view.ID).Scan(&metadata.pending.StorageObjectKey))
	// A valid session in another workspace cannot discover this attachment.
	_, denied := attachments.Metadata(ctx, service.AttachmentAuthInput{AttachmentID: view.ID, UserID: efficacyOtherUser, SessionID: efficacyOtherSession})
	if !errors.Is(denied, domain.ErrNotFound) {
		t.Fatalf("cross-tenant metadata: %v", denied)
	}
	f := &gateFixture{router: router, store: metadata, objects: objects, keys: keys}
	publisher := &lostEfficacyEvent{pool: pool, t: t, failure: errors.New("synthetic notification loss")}
	if receipts == nil {
		worker := service.NewMalwareScanService(storage.NewPGXScanStore(pool), db, objects, keys, malware, publisher, a, 30*time.Second, logger)
		return f, worker, metrics, publisher
	}
	worker := service.NewMalwareScanService(storage.NewPGXScanStore(receipts.scannerDB), receipts.verifier, receipts.reader, keys, malware, publisher, a, 30*time.Second, logger)
	worker.SetFormatProfiles(profiles)
	worker.SetScanReceiptsRequired(true)
	return f, worker, metrics, publisher
}

func legacyEfficacyUpload(t *testing.T, ctx context.Context, attachments *service.AttachmentService, destination domain.Destination, input service.UploadInput) service.AttachmentView {
	t.Helper()
	target, err := attachments.AuthorizeUpload(ctx, service.AuthorizeUploadInput{Destination: destination, UserID: testUserID, SessionID: testSessionID})
	efficacyOK(t, err)
	input.Target = target
	view, err := attachments.Upload(ctx, input)
	efficacyOK(t, err)
	return view
}

func efficacyHTTPUpload(t *testing.T, ctx context.Context, router http.Handler, destination domain.Destination, input service.UploadInput) service.AttachmentView {
	t.Helper()
	content, err := io.ReadAll(input.Content)
	efficacyOK(t, err)
	path := channelUploadPath(destination.ID)
	if destination.Kind == domain.DestinationKindDM {
		path = dmUploadPath(destination.ID)
	}
	req := uploadRequest(t, path, filePart{field: "file", filename: input.Filename, contentType: input.DeclaredMIME, content: content}).WithContext(ctx)
	record := httptest.NewRecorder()
	router.ServeHTTP(record, req)
	if record.Code != http.StatusCreated {
		t.Fatalf("multipart upload returned %d: %s", record.Code, record.Body.String())
	}
	var envelope struct {
		Data service.AttachmentView `json:"data"`
	}
	efficacyOK(t, json.Unmarshal(record.Body.Bytes(), &envelope))
	return envelope.Data
}

func assertEfficacyBlocked(t *testing.T, f *gateFixture) {
	t.Helper()
	for _, route := range []struct {
		suffix  string
		headers map[string]string
	}{
		{"/content", nil}, {"/content", map[string]string{"Range": "bytes=0-9"}},
		{"/preview", nil}, {"/audio.mp3", nil}, {"/document-preview", nil}, {"/document-preview/pages/1", nil},
	} {
		assertRefusedWithoutContent(t, f.get(t, route.suffix, route.headers), f.objects)
	}
}
func efficacyGuardian(t *testing.T, ctx context.Context, authorize func(signatures.Manifest) *scanreceipt.Signer) scanner.Scanner {
	t.Helper()
	age := 365 * 24 * time.Hour // Offline historic signed fixture only; no operational policy change.
	store := signatures.Store{Root: t.TempDir()}
	candidate := filepath.Join(store.Root, "candidate")
	efficacyOK(t, signatures.CopyDatabases("/var/lib/clamav", candidate))
	manifest, err := signatures.Verify(ctx, candidate, time.Now().UTC(), age)
	efficacyOK(t, err)
	efficacyOK(t, store.WithLock(func() error { return store.Promote(candidate, manifest, time.Now().UTC()) }))
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	serverIdentity, clientIdentity := guardiantest.Pair(t)
	var signer *scanreceipt.Signer
	if authorize != nil {
		signer = authorize(manifest)
	}
	go func() {
		if signer != nil {
			done <- signatureguard.ServeWithReceipts(runCtx, store, "/test/clamd.conf", age, signatureguard.ReceiptEndpoint{Address: "127.0.0.1:3310", ProbePort: 3311, Identity: serverIdentity, Signer: signer})
			return
		}
		done <- signatureguard.ServeAuthenticated(runCtx, store, "/test/clamd.conf", "127.0.0.1:3310", age, serverIdentity)
	}()
	t.Cleanup(sync.OnceFunc(func() {
		cancel()
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Errorf("Guardian shutdown: %v", err)
			}
		case <-time.After(15 * time.Second):
			t.Error("Guardian did not stop")
		}
	}))
	guardiantest.WaitReady(t, ctx, "127.0.0.1:3310", clientIdentity)
	if signer != nil {
		efficacyOK(t, httpserver.CheckLocalProbe(3311, "/healthz"))
		efficacyOK(t, httpserver.CheckLocalProbe(3311, "/readyz"))
	}
	malware, err := scanner.NewGuarded("127.0.0.1:3310", 30*time.Second, age, clientIdentity)
	efficacyOK(t, err)
	return malware
}
func efficacyDSN(user string) string {
	return "host=/pgsocket dbname=nchat_scan_test user=" + user + " sslmode=disable"
}

func efficacyPool(t *testing.T, ctx context.Context, user string) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(ctx, efficacyDSN(user))
	efficacyOK(t, err)
	t.Cleanup(pool.Close)
	return pool
}

func TestIsolatedReceiptEfficacy(t *testing.T) {
	if os.Getenv("NCHAT_D_EFFICACY_TEST") != "owned-network-none" {
		t.Skip("requires scripts/testing/clamav-efficacy-isolated.sh --receipts")
	}
	// Same contract as production: dial the address, verify the pinned DNS SAN.
	filer := storage.FilerTLS{ServerName: "seaweedfs.nchat-fixture.k3s.nic-labs.com", CAFile: "/test/filer.crt"}
	writer, err := storage.NewPinnedSeaweedFSStore("https://127.0.0.1:8888", 3*time.Second, "/filer-writer", true, filer)
	efficacyOK(t, err)
	t.Setenv("PROMETHEUS_METRICS_ENABLED", "true")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	reader, err := storage.NewPinnedSeaweedFSStore("https://127.0.0.1:8888", 3*time.Second, "/filer-reader", false, filer)
	efficacyOK(t, err)
	awaitEfficacyDependency(t, ctx, "Filer HTTPS", reader.Ping)

	admin := efficacyPool(t, ctx, "nchat_migrator")
	api := efficacyPool(t, ctx, "nchat_receipt_api")

	seedEfficacyDestinations(t, ctx, api)
	malware := efficacyGuardian(t, ctx, func(manifest signatures.Manifest) *scanreceipt.Signer {
		return efficacyAuthorizeReceipts(t, ctx, admin, manifest)
	})
	verifier, stopVerifier := startEfficacyVerifier(t, ctx)
	receipts := &efficacyReceiptPath{scannerDB: efficacyPool(t, ctx, "nchat_receipt_scanner"), verifier: verifier, reader: reader, writer: writer}
	target := domain.Destination{Kind: domain.DestinationKindChannel, ID: testChannelID}
	for _, tc := range []struct{ name, body, status string }{
		{"benign", "Synthetic upload covered by the Guardian receipt.\n", "clean"},
		{"eicar", signatureguard.SyntheticPayload, "rejected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := service.UploadInput{Filename: "fixture.txt", DeclaredMIME: "text/plain", Content: strings.NewReader(tc.body)}
			f, worker, _, publisher := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
			assertEfficacyBlocked(t, f)
			n, err := worker.ProcessDue(ctx)
			efficacyOK(t, err)
			if n != 1 || publisher.calls != 1 {
				t.Fatalf("scan did not reach a committed verdict: processed=%d, published=%d", n, publisher.calls)
			}
			assertReceiptEfficacyResult(t, ctx, f, api, tc.body, tc.status)
			if tc.status == "clean" {
				assertReceiptRanges(t, f, tc.body)
				assertOriginalReplacementBlocked(t, ctx, f, api, strings.Repeat("x", len(tc.body)))
			}
		})
	}
	t.Run("real preview and authorized cleanup", func(t *testing.T) {
		assertReceiptPreview(t, ctx, api, receipts, malware, target)
	})
	t.Run("signed receipt for other content", func(t *testing.T) {
		assertReceiptRejectsOtherBytes(t, ctx, api, receipts, malware, target)
	})
	t.Run("supported corpus", func(t *testing.T) {
		group := domain.Destination{Kind: domain.DestinationKindDM, ID: efficacyGroupID}
		assertReceiptCorpus(t, ctx, api, receipts, malware, group)
	})
	t.Run("legacy attachment resealed", func(t *testing.T) {
		assertLegacyReseal(t, ctx, admin, api, receipts, malware, target)
	})
	t.Run("verifier stopped keeps upload quarantined", func(t *testing.T) {
		stopVerifier()
		input := service.UploadInput{Filename: "offline.txt", DeclaredMIME: "text/plain", Content: strings.NewReader("Synthetic verifier outage.")}
		f, worker, _, publisher := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
		processed, err := worker.ProcessDue(ctx)
		efficacyOK(t, err)
		if processed != 1 || publisher.calls != 0 {
			t.Fatalf("outage scan processed=%d, published=%d", processed, publisher.calls)
		}
		assertReceiptEfficacyResult(t, ctx, f, api, "Synthetic verifier outage.", "pending_scan")
	})
}

// A file approved before 000023 is clean, unsealed and has no scan evidence or
// format identity (production holds 14k of these). With receipts active it is
// not deliverable; the reseal (000026 + legacy-reseal) returns it through the
// real worker, Guardian and verifier, and the original comes back intact.
func assertLegacyReseal(t *testing.T, ctx context.Context, admin, api *pgxpool.Pool, receipts *efficacyReceiptPath, malware scanner.Scanner, target domain.Destination) {
	t.Helper()
	body := "Synthetic attachment approved by the 2026.10.14 release.\n"
	input := service.UploadInput{Filename: "historico.txt", DeclaredMIME: "text/plain", Content: strings.NewReader(body)}
	f, worker, _, _ := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
	n, err := worker.ProcessDue(ctx)
	efficacyOK(t, err)
	if n != 1 {
		t.Fatalf("initial scan processed=%d", n)
	}
	id := f.store.attachmentID()
	// Fixture only: the owner rewrites the row into the pre-000023 shape. The
	// guards would refuse this, which is the point of the migration under test.
	tx, err := admin.Begin(ctx)
	efficacyOK(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, "ALTER TABLE files.attachments DISABLE TRIGGER USER")
	efficacyOK(t, err)
	_, err = tx.Exec(ctx, `UPDATE files.attachments SET scan_content_sha256=NULL, format_policy_version=0, format_scan_version=0,
	 format_id='', scan_signature_generation=NULL, scan_engine_version=NULL, scan_signature_version=NULL,
	 scan_database_time=NULL, scan_loaded_at=NULL, scan_completed_at=NULL WHERE id=$1 AND status='clean'`, id)
	efficacyOK(t, err)
	_, err = tx.Exec(ctx, "ALTER TABLE files.attachments ENABLE TRIGGER USER")
	efficacyOK(t, err)
	efficacyOK(t, tx.Commit(ctx))

	if result := f.get(t, "/content", nil); result.Code == http.StatusOK {
		t.Fatal("an unsealed legacy original was delivered with receipts active")
	}
	resealer := service.NewLegacyResealer(receipts.reader, f.keys, storage.NewPGXLegacyResealStore(api),
		filepolicy.Profiles{Data: true, Office: true, Archives: true}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	resealer.MaxPending = 0
	report, err := resealer.Run(ctx)
	efficacyOK(t, err)
	if report.Resealed != 1 || report.Failed != 0 || report.Refused != 0 {
		t.Fatalf("reseal report %+v", report)
	}
	var audited int
	efficacyOK(t, admin.QueryRow(ctx, "SELECT count(*) FROM files.legacy_reseals WHERE attachment_id=$1", id).Scan(&audited))
	if audited != 1 {
		t.Fatalf("reseal audit rows = %d", audited)
	}
	n, err = worker.ProcessDue(ctx)
	efficacyOK(t, err)
	if n != 1 {
		t.Fatalf("reseal scan processed=%d", n)
	}
	assertReceiptEfficacyResult(t, ctx, f, api, body, "clean")
	assertReceiptRanges(t, f, body)
}

func assertReceiptCorpus(t *testing.T, ctx context.Context, api *pgxpool.Pool, receipts *efficacyReceiptPath, malware scanner.Scanner, target domain.Destination) {
	t.Helper()
	entries, err := os.ReadDir("/corpus")
	efficacyOK(t, err)
	for _, entry := range entries {
		if entry.Name() == "README.md" {
			continue
		}
		t.Run(entry.Name(), func(t *testing.T) {
			body, err := os.ReadFile("/corpus/" + entry.Name())
			efficacyOK(t, err)
			declared := "application/octet-stream"
			if entry.Name() == "silence.m4a" {
				declared = "audio/x-m4a"
			}
			input := service.UploadInput{Filename: entry.Name(), DeclaredMIME: declared, Content: bytes.NewReader(body)}
			f, worker, _, publisher := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
			assertEfficacyBlocked(t, f)
			processed, err := worker.ProcessDue(ctx)
			efficacyOK(t, err)
			if processed != 1 || publisher.calls != 1 {
				t.Fatalf("scan did not reach a committed verdict: processed=%d, published=%d", processed, publisher.calls)
			}
			assertReceiptEfficacyResult(t, ctx, f, api, string(body), "clean")
		})
	}
}

func assertReceiptRanges(t *testing.T, f *gateFixture, body string) {
	t.Helper()
	part := f.get(t, "/content", map[string]string{"Range": "bytes=0-7"})
	if part.Code != http.StatusPartialContent || part.Body.String() != body[:8] {
		t.Fatal("verified Range returned unexpected bytes")
	}
	multi := f.get(t, "/content", map[string]string{"Range": "bytes=0-7,12-15"})
	if multi.Code != http.StatusRequestedRangeNotSatisfiable || errorCode(t, multi) != "range_not_supported" {
		t.Fatalf("multiple ranges returned %d instead of the unsupported-range contract", multi.Code)
	}
}

func assertReceiptPreview(t *testing.T, ctx context.Context, api *pgxpool.Pool, receipts *efficacyReceiptPath, malware scanner.Scanner, target domain.Destination) {
	t.Helper()
	source, err := os.ReadFile("/corpus/image.png")
	efficacyOK(t, err)
	input := service.UploadInput{Filename: "fixture.png", DeclaredMIME: "image/png", Content: bytes.NewReader(source)}
	f, worker, _, publisher := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
	assertEfficacyBlocked(t, f)
	processed, err := worker.ProcessDue(ctx)
	efficacyOK(t, err)
	if processed != 1 || publisher.calls != 1 {
		t.Fatalf("image scan processed=%d, published=%d", processed, publisher.calls)
	}
	assertReceiptEfficacyResult(t, ctx, f, api, string(source), "clean")

	previews := efficacyPool(t, ctx, "nchat_receipt_preview")
	locks, ok := storage.LockConnPoolFrom(previews)
	if !ok {
		t.Fatal("preview role lacks a fence pool")
	}
	previewer := service.NewPreviewService(storage.NewPGXPreviewStore(previews), receipts.writer, f.keys, preview.New(),
		storage.NewPGXAttachmentFence(locks, previews, nil), storage.NewPGXObjectCleanupStore(previews), nil, nil)
	count, err := previewer.ProcessDue(ctx)
	efficacyOK(t, err)
	if count != 1 {
		t.Fatalf("preview worker processed %d jobs", count)
	}
	result := f.get(t, "/preview", nil)
	if result.Code != http.StatusOK || result.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("preview returned %d, content-type %q", result.Code, result.Header().Get("Content-Type"))
	}
	_, err = jpeg.Decode(result.Body)
	efficacyOK(t, err)

	assertOriginalReplacementBlocked(t, ctx, f, api, strings.Repeat("x", len(source)))
	if replaced := f.get(t, "/preview", nil); replaced.Code < 400 {
		t.Fatalf("preview survived original replacement: %d", replaced.Code)
	}

	original := f.store.pending.StorageObjectKey
	efficacyOK(t, receipts.writer.Delete(ctx, original))
	if _, err := receipts.reader.Open(ctx, original); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("authorized Filer cleanup failed: %v", err)
	}
}

func assertOriginalReplacementBlocked(t *testing.T, ctx context.Context, f *gateFixture, db *pgxpool.Pool, other string) {
	t.Helper()
	id := uuid.MustParse(f.store.attachmentID())
	var workspace uuid.UUID
	var wrapped []byte
	var keyID, objectKey string
	binding := crypto.Binding{AttachmentID: id, PlaintextSize: int64(len(other))}
	err := db.QueryRow(ctx, `SELECT workspace_id,wrapped_dek,kek_key_id,storage_object_key,dek_wrap_version,envelope_version
  FROM files.attachments WHERE id=$1`, id).Scan(&workspace, &wrapped, &keyID, &objectKey, &binding.KeyWrapVersion, &binding.ContentEnvelopeVersion)
	efficacyOK(t, err)
	binding.WorkspaceID = workspace
	dek, err := f.keys.Unwrap(wrapped, keyID, binding)
	efficacyOK(t, err)
	encoded, err := crypto.NewEncryptingReader(strings.NewReader(other), dek, id)
	efficacyOK(t, err)
	_, err = f.objects.Put(ctx, objectKey, encoded)
	efficacyOK(t, err)
	for _, headers := range []map[string]string{nil, {"Range": "bytes=0-7"}} {
		r := f.get(t, "/content", headers)
		if r.Code < 400 || bytes.Contains(r.Body.Bytes(), []byte(other[:8])) {
			t.Errorf("replacement delivered for range %v: status=%d", headers, r.Code)
		}
	}
}

func assertReceiptRejectsOtherBytes(t *testing.T, ctx context.Context, api *pgxpool.Pool, receipts *efficacyReceiptPath, malware scanner.Scanner, target domain.Destination) {
	t.Helper()
	input := service.UploadInput{Filename: "fixture.txt", DeclaredMIME: "text/plain", Content: strings.NewReader("Original fixture A.")}
	f, _, _, publisher := newEfficacyFixtureWithRoles(t, ctx, api, receipts, malware, input, target)
	jobs, err := storage.NewPGXScanStore(receipts.scannerDB).ClaimDueScans(ctx, 1, 60*time.Second)
	efficacyOK(t, err)
	if len(jobs) != 1 {
		t.Fatal("expected one test claim")
	}
	job := jobs[0]
	claim, err := scanreceipt.ParseClaim(job.AttachmentID, job.WorkspaceID, job.ClaimToken, strconv.Itoa(job.PolicyVersion))
	efficacyOK(t, err)
	verdict, receipt, err := malware.(scanner.ReceiptScanner).ScanWithReceipt(ctx, strings.NewReader("Original fixture B."), claim)
	efficacyOK(t, err)
	if verdict != scanner.VerdictClean {
		t.Fatal("expected a real clean receipt for the other bytes")
	}
	attempt := service.ScanApproval{AttachmentID: job.AttachmentID, WorkspaceID: job.WorkspaceID, ClaimToken: job.ClaimToken}
	for _, proof := range []string{receipt, receipt + "a", ""} {
		attempt.Receipt = proof
		_, err = receipts.verifier.MarkScanClean(ctx, attempt)
		if !errors.Is(err, service.ErrSignaturePolicyInvalid) || publisher.calls != 0 {
			t.Fatalf("mismatched, forged or absent proof was not blocked: %v", err)
		}
	}
	assertReceiptEfficacyResult(t, ctx, f, api, "Original fixture A.", "pending_scan")
	assertReceiptReplayBlocked(t, ctx, malware.(scanner.ReceiptScanner), claim, receipts.verifier, attempt)

}

func assertReceiptReplayBlocked(t *testing.T, ctx context.Context, malware scanner.ReceiptScanner, claim scanreceipt.Claim, verifier *storage.ReceiptClient, attempt service.ScanApproval) {
	t.Helper()
	verdict, proof, err := malware.ScanWithReceipt(ctx, strings.NewReader("Original fixture A."), claim)
	efficacyOK(t, err)
	if verdict != scanner.VerdictClean {
		t.Fatal("the original fixture should be clean")
	}
	attempt.Receipt = proof
	_, err = verifier.MarkScanClean(ctx, attempt)
	efficacyOK(t, err)
	if _, err := verifier.MarkScanClean(ctx, attempt); !errors.Is(err, service.ErrScanSuperseded) {
		t.Fatalf("receipt replay: %v", err)
	}
}

func startEfficacyVerifier(t *testing.T, ctx context.Context) (*storage.ReceiptClient, func()) {
	t.Helper()
	serverIdentity, clientIdentity := guardiantest.Pair(t)
	command := exec.Command("/test/file-service")
	command.Env = append(os.Environ(), "FILE_BOOT_MODE=receipt-verifier", "PORT=8083",
		"DATABASE_URL="+efficacyDSN("nchat_receipt_verifier"),
		"FILE_MALWARE_RECEIPT_VERIFIER_TLS_DIR="+serverIdentity.Directory,
		"FILE_MALWARE_RECEIPT_VERIFIER_TLS_PEER_DNS="+serverIdentity.PeerDNS)
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	efficacyOK(t, command.Start())
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	stop := sync.OnceFunc(func() {
		_ = command.Process.Signal(syscall.SIGTERM)
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("verifier shutdown: %v", err)
			}
		case <-time.After(15 * time.Second):
			_ = command.Process.Kill()
			t.Errorf("verifier timed out before forced shutdown: %v", <-done)
		}
	})
	t.Cleanup(stop)
	awaitEfficacyDependency(t, ctx, "receipt verifier", func(context.Context) error {
		return httpserver.CheckLocalProbe(8084, "/readyz")
	})
	client, err := storage.NewReceiptClient("127.0.0.1:8083", clientIdentity)
	efficacyOK(t, err)
	return client, stop
}

func awaitEfficacyDependency(t *testing.T, ctx context.Context, name string, check func(context.Context) error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		err := check(ctx)
		if err == nil {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s did not become ready: %v", name, err)
		case <-tick.C:
		}
	}
}

func efficacyAuthorizeReceipts(t *testing.T, ctx context.Context, db *pgxpool.Pool, manifest signatures.Manifest) *scanreceipt.Signer {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	efficacyOK(t, err)
	_, err = db.Exec(ctx, `INSERT INTO files.scan_receipt_keys VALUES ('efficacy', $1, now()-interval '1 minute',now()+interval '1 hour')`, []byte(public))
	efficacyOK(t, err)
	_, err = db.Exec(ctx, `INSERT INTO files.scan_receipt_generations VALUES ($1,$2,$3,$4)`,
		manifest.ID(), manifest.Engine, manifest.DailyVersion, manifest.DatabaseTime)
	efficacyOK(t, err)
	_, err = db.Exec(ctx, `SELECT files.enable_scan_receipts('isolated-efficacy-fixture')`)
	efficacyOK(t, err)
	signer, err := scanreceipt.NewSigner("efficacy", private.Seed(), 1)
	efficacyOK(t, err)
	return signer
}

func assertReceiptEfficacyResult(t *testing.T, ctx context.Context, f *gateFixture, db *pgxpool.Pool, body, want string) {
	t.Helper()
	var status string
	var digest []byte
	var size int
	err := db.QueryRow(ctx, "SELECT status,scan_content_sha256,size_bytes FROM files.attachments WHERE id=$1", f.store.attachmentID()).Scan(&status, &digest, &size)
	efficacyOK(t, err)
	expected := sha256.Sum256([]byte(body))
	if status != want || size != len(body) || !bytes.Equal(digest, expected[:]) {
		t.Fatalf("persisted result = %s, size = %d, digest matches = %v", status, size, bytes.Equal(digest, expected[:]))
	}
	if want == "clean" {
		result := f.get(t, "/content", nil)
		if result.Code != http.StatusOK || sha256.Sum256(result.Body.Bytes()) != expected {
			t.Fatal("clean original not preserved")
		}
		if !strings.HasPrefix(result.Header().Get("Content-Disposition"), "attachment;") || result.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal("original missing safe download headers")
		}
		return
	}
	assertEfficacyBlocked(t, f)
}

func efficacyOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

const (
	efficacyGroupID        = "88888888-8888-4888-8888-888888888888"
	efficacyOtherUser      = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	efficacyOtherSession   = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	efficacyOtherWorkspace = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
)

func seedEfficacyDestinations(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	_, err := pool.Exec(ctx, `WITH users AS (
 INSERT INTO auth.users(id,email,display_name) VALUES($1,'member@example.test','Synthetic member'),($2,'other@example.test','Other tenant')
 ), workspaces AS (
 INSERT INTO chat.workspaces(id,slug,name) VALUES($3,'d-corpus','Synthetic corpus'),($4,'d-other','Other tenant')
 ), members AS (
 INSERT INTO chat.workspace_members(workspace_id,user_id) VALUES($3,$1),($4,$2)
 ) INSERT INTO chat.channels(id,workspace_id,slug,display_name,type,is_general)
 VALUES($5,$3,'geral','Geral','public',true),(gen_random_uuid(),$4,'geral','Geral','public',true)`,
		testUserID, efficacyOtherUser, gateWorkspaceID, efficacyOtherWorkspace, testChannelID)
	efficacyOK(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO auth.user_sessions(id,user_id,refresh_token_hash,idle_expires_at)
 VALUES($1,$2,'synthetic-session-main',now()+interval '1 hour'),($3,$4,'synthetic-session-other',now()+interval '1 hour')`, testSessionID, testUserID, efficacyOtherSession, efficacyOtherUser)
	efficacyOK(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO chat.dm_conversations(id,workspace_id,type,direct_pair_key,created_by)
 VALUES($1,$3,'direct','synthetic-direct-pair',$4),($2,$3,'group',NULL,$4)`, testDMID, efficacyGroupID, gateWorkspaceID, testUserID)
	efficacyOK(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO chat.dm_members(conversation_id,user_id) VALUES($1,$3),($2,$3)`, testDMID, efficacyGroupID, testUserID)
	efficacyOK(t, err)
}

// Fixed corpus and concurrency=1; direct ProcessDue intentionally excludes the
// scheduler's idle poll. This component measurement cannot validate production SLOs.
func runEfficacyBenchmark(t *testing.T, ctx context.Context, pool *pgxpool.Pool, malware scanner.Scanner) {
	t.Helper()
	for _, size := range []int{1024, 1 << 20, 10 << 20} {
		body := bytes.Repeat([]byte("NChat isolated benign corpus.\n"), size/29+1)[:size]
		samples := map[string][]float64{"queue_age": {}, "scan_attempt": {}, "finalized_to_clean_ack": {}, "finalized_to_download_complete": {}}
		started := time.Now()
		for i := 0; i < 11; i++ {
			input := service.UploadInput{Filename: "synthetic.txt", DeclaredMIME: "text/plain", Content: bytes.NewReader(body)}
			f, worker, metrics, publisher := newEfficacyFixture(t, ctx, pool, malware, input, domain.Destination{Kind: domain.DestinationKindChannel, ID: testChannelID})
			publisher.failure = nil
			var finalized time.Time
			efficacyOK(t, pool.QueryRow(ctx, "SELECT uploaded_at FROM files.attachments WHERE id=$1", f.store.attachmentID()).Scan(&finalized))
			n, err := worker.ProcessDue(ctx)
			efficacyOK(t, err)
			if n != 1 {
				t.Fatal("benchmark claim absent")
			}
			response := f.get(t, "/content", nil)
			if response.Code != 200 || sha256.Sum256(response.Body.Bytes()) != sha256.Sum256(body) {
				t.Fatal("benchmark correctness failed")
			}
			downloadElapsed := time.Since(finalized).Seconds()
			if i == 0 {
				continue
			} // One documented warm-up per size; never hide errors.
			exposed := scrapeScanMetrics(metrics)
			for key, name := range map[string]string{
				"queue_age":              "nchat_file_malware_scan_wait_seconds_sum",
				"scan_attempt":           "nchat_file_malware_scan_duration_seconds_sum",
				"finalized_to_clean_ack": `nchat_file_malware_scan_finalized_to_verdict_seconds_sum{result="clean"}`,
			} {
				samples[key] = append(samples[key], efficacySample(t, exposed, name))
			}
			samples["finalized_to_download_complete"] = append(samples["finalized_to_download_complete"], downloadElapsed)
		}
		quantiles := map[string][]float64{}
		for key, values := range samples {
			sort.Float64s(values)
			quantiles[key] = []float64{values[4], values[9], values[9]}
		}
		report := map[string]any{"bytes": size, "format": "text/plain", "sha256": fmt.Sprintf("%x", sha256.Sum256(body)), "samples": 10, "warmup": 1, "concurrency": 1, "seconds_including_warmup": time.Since(started).Seconds(), "p50_p95_p99_seconds_nearest_rank": quantiles, "errors": 0, "scheduler": "direct ProcessDue, no idle poll", "storage": "in-memory ciphertext fixture"}
		encoded, err := json.Marshal(report)
		efficacyOK(t, err)
		t.Logf("D_BENCHMARK %s", encoded)
	}
}
func efficacySample(t *testing.T, exposed, name string) float64 {
	t.Helper()
	for _, line := range strings.Split(exposed, "\n") {
		if strings.HasPrefix(line, name+" ") {
			value, err := strconv.ParseFloat(strings.TrimPrefix(line, name+" "), 64)
			efficacyOK(t, err)
			return value
		}
	}
	t.Fatalf("benchmark metric absent: %s", name)
	return 0
}
