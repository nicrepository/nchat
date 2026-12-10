package service_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

// fakeResealStore serves one page of candidates and records the reseals.
type fakeResealStore struct {
	candidates []service.LegacyCandidate
	served     bool
	reseals    []service.LegacyReseal
	pending    []int64 // successive CountPendingScans answers; last one repeats
	counts     int
}

func (s *fakeResealStore) ListLegacyResealCandidates(_ context.Context, after *service.LegacyCursor, _ int) ([]service.LegacyCandidate, error) {
	if s.served || after != nil {
		return nil, nil
	}
	s.served = true
	return s.candidates, nil
}

func (s *fakeResealStore) ResealLegacyAttachment(_ context.Context, r service.LegacyReseal) (string, error) {
	s.reseals = append(s.reseals, r)
	return "resealed", nil
}

func (s *fakeResealStore) CountPendingScans(context.Context) (int64, error) {
	if len(s.pending) == 0 {
		return 0, nil
	}
	i := s.counts
	if i >= len(s.pending) {
		i = len(s.pending) - 1
	}
	s.counts++
	return s.pending[i], nil
}

// legacyObject stores plain as a real NCF1 object the way the 2026.10.14
// file-service did, and returns the candidate row describing it.
func legacyObject(t *testing.T, keys *crypto.Keyring, objects *fakeObjects, filename string, plain []byte) service.LegacyCandidate {
	t.Helper()
	id, workspace := uuid.New(), uuid.New()
	dataKey, err := crypto.NewDataKey()
	if err != nil {
		t.Fatal(err)
	}
	enc, err := crypto.NewEncryptingReader(bytes.NewReader(plain), dataKey, id)
	if err != nil {
		t.Fatal(err)
	}
	key := "attachments/" + id.String()
	if _, err := objects.Put(context.Background(), key, enc); err != nil {
		t.Fatal(err)
	}
	wrapped, kekID, err := keys.Wrap(dataKey, crypto.Binding{
		AttachmentID: id, WorkspaceID: workspace, PlaintextSize: int64(len(plain)),
		KeyWrapVersion: crypto.KeyWrapVersion, ContentEnvelopeVersion: crypto.EnvelopeVersion,
	})
	if err != nil {
		t.Fatal(err)
	}
	return service.LegacyCandidate{
		ID: id.String(), WorkspaceID: workspace.String(), ObjectKey: key, Filename: filename,
		Size: int64(len(plain)), WrappedDEK: wrapped, KEKKeyID: kekID,
		EnvelopeVersion: crypto.EnvelopeVersion, KeyWrapVersion: crypto.KeyWrapVersion, CreatedAt: time.Now(),
	}
}

func corpus(t *testing.T, name string) []byte {
	t.Helper()
	b, err := fs.ReadFile(os.DirFS(filepath.Join("..", "filepolicy", "testdata")), name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newResealer(objects *fakeObjects, keys *crypto.Keyring, store *fakeResealStore) *service.LegacyResealer {
	r := service.NewLegacyResealer(objects, keys, store, filepolicy.Profiles{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	r.Wait = time.Millisecond
	return r
}

func TestLegacyResealSealsAuthenticatedPlaintext(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	pdf, png := corpus(t, "document.pdf"), corpus(t, "image.png")
	store := &fakeResealStore{candidates: []service.LegacyCandidate{
		legacyObject(t, keys, objects, "relatorio.pdf", pdf),
		legacyObject(t, keys, objects, "foto.png", png),
	}}
	report, err := newResealer(objects, keys, store).Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if report.Seen != 2 || report.Resealed != 2 || report.Failed != 0 || len(store.reseals) != 2 {
		t.Fatalf("report %+v reseals %d", report, len(store.reseals))
	}
	for i, plain := range [][]byte{pdf, png} {
		got, want := store.reseals[i], sha256.Sum256(plain)
		if !bytes.Equal(got.Digest, want[:]) || got.Size != int64(len(plain)) {
			t.Fatalf("reseal %d: digest or size of the plaintext not recorded", i)
		}
		if got.PolicyVersion != filepolicy.Version || got.FormatID == "" || got.DetectedMIME == "" {
			t.Fatalf("reseal %d: format not identified: %+v", i, got)
		}
	}
}

func TestLegacyResealDryRunWritesNothing(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	store := &fakeResealStore{candidates: []service.LegacyCandidate{legacyObject(t, keys, objects, "a.pdf", corpus(t, "document.pdf"))}}
	r := newResealer(objects, keys, store)
	r.DryRun = true
	report, err := r.Run(context.Background())
	if err != nil || report.Resealed != 1 || len(store.reseals) != 0 || store.counts != 0 {
		t.Fatalf("dry run: report %+v err %v writes %d counts %d", report, err, len(store.reseals), store.counts)
	}
}

func TestLegacyResealRefusesTamperedOrResizedObjects(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	tampered := legacyObject(t, keys, objects, "a.pdf", corpus(t, "document.pdf"))
	_, body := objects.only(t)
	body = append([]byte(nil), body...)
	body[len(body)/2] ^= 0xff
	objects.replace(tampered.ObjectKey, body)
	resized := legacyObject(t, keys, objects, "b.pdf", corpus(t, "document.pdf"))
	resized.Size++
	store := &fakeResealStore{candidates: []service.LegacyCandidate{tampered, resized}}
	report, err := newResealer(objects, keys, store).Run(context.Background())
	if err != nil || report.Failed != 2 || len(store.reseals) != 0 {
		t.Fatalf("report %+v err %v writes %d", report, err, len(store.reseals))
	}
}

func TestLegacyResealLeavesPolicyRefusalsAlone(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	// A PDF named as a program: the current policy refuses it at upload.
	store := &fakeResealStore{candidates: []service.LegacyCandidate{legacyObject(t, keys, objects, "setup.exe", corpus(t, "document.pdf"))}}
	report, err := newResealer(objects, keys, store).Run(context.Background())
	if err != nil || report.Refused != 1 || len(store.reseals) != 0 {
		t.Fatalf("report %+v err %v writes %d", report, err, len(store.reseals))
	}
}

func TestLegacyResealWaitsForAShortQueue(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	store := &fakeResealStore{
		candidates: []service.LegacyCandidate{legacyObject(t, keys, objects, "a.pdf", corpus(t, "document.pdf"))},
		pending:    []int64{10, 12, 3},
	}
	report, err := newResealer(objects, keys, store).Run(context.Background())
	if err != nil || report.Resealed != 1 || store.counts != 3 {
		t.Fatalf("report %+v err %v counts %d", report, err, store.counts)
	}
}

func TestLegacyResealStopsWhenCancelledWhileWaiting(t *testing.T) {
	keys, objects := testKeyring(t), newFakeObjects()
	store := &fakeResealStore{
		candidates: []service.LegacyCandidate{legacyObject(t, keys, objects, "a.pdf", corpus(t, "document.pdf"))},
		pending:    []int64{50},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := newResealer(objects, keys, store).Run(ctx); err == nil || len(store.reseals) != 0 {
		t.Fatalf("expected cancellation without writes, got err %v writes %d", err, len(store.reseals))
	}
}
