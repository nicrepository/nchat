package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"golang.org/x/sync/semaphore"
)

type encryptedObjectReader interface {
	Open(context.Context, string) (io.ReadCloser, error)
	OpenRange(context.Context, string, int64) (io.ReadCloser, error)
}

// spoolBudgetBytes is how much ciphertext may be spooled to disk at once per
// process: four originals of the largest size an upload may have. It is the
// same worst case the earlier four-slot bound allowed, and what the API pod's
// /tmp volume is sized for (2204Mi in production).
var spoolBudgetBytes = 4 * crypto.CiphertextSize(domain.MaxMaxUploadBytes)

// spoolBudget weighs each spooled original by its own ciphertext size (issue
// #1305). A count of four treated a 400 KB image like a 512 MiB one, so the
// fifth delivery in flight — however small — answered 503. Weighed, many small
// originals share what four large ones would take, and a delivery that does
// not fit waits, within its request, instead of refusing. The semaphore is
// FIFO, so a large original is not starved by a stream of small ones.
var spoolBudget = semaphore.NewWeighted(spoolBudgetBytes)

// previewVerificationSlots bounds how many originals are decrypted and hashed
// at once to vouch for their previews. Unlike the spool slots it waits for a
// slot, within the request's context, instead of refusing: a busy moment delays
// a thumbnail rather than failing it. It spools nothing to disk.
var previewVerificationSlots = make(chan struct{}, 8)

// sealUsable reports whether an object carries a seal that can be checked: a
// SHA-256 digest and a length inside what an upload may ever be. Anything else
// is refused by both the delivery and the preview check, never trusted.
func sealUsable(object encryptedObject) bool {
	return len(object.digest) == sha256.Size && object.size > 0 && object.size <= domain.MaxMaxUploadBytes
}

// verifyOriginalSeal proves that the stored original decrypts to exactly its
// sealed length and SHA-256, reading it once and keeping nothing.
func verifyOriginalSeal(
	ctx context.Context, keys *crypto.Keyring, objects encryptedObjectReader, logger *slog.Logger, object encryptedObject,
) error {
	if !sealUsable(object) {
		return fmt.Errorf("%w: attachment integrity seal unavailable", domain.ErrUnavailable)
	}
	select {
	case previewVerificationSlots <- struct{}{}:
	case <-ctx.Done():
		return fmt.Errorf("%w: %w", domain.ErrUnavailable, ctx.Err())
	}
	defer func() { <-previewVerificationSlots }()
	dataKey, objectID, err := unwrapObjectKey(keys, object)
	if err != nil {
		return err
	}
	body, err := openStoredObject(ctx, objects, logger, object)
	if err != nil {
		return err
	}
	defer func() { _ = body.Close() }()
	return verifySnapshotStream(ctx, io.Discard, body, object, dataKey, objectID)
}

type verifiedSnapshot struct {
	file   *os.File
	size   int64
	weight int64
	closed sync.Once
}

// Close removes the spooled copy and returns its share of the budget, once.
func (s *verifiedSnapshot) Close() error {
	var err error
	s.closed.Do(func() {
		err = s.file.Close()
		spoolBudget.Release(s.weight)
	})
	return err
}

func (s *verifiedSnapshot) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	return s.OpenRange(ctx, key, 0)
}

func (s *verifiedSnapshot) OpenRange(ctx context.Context, _ string, offset int64) (io.ReadCloser, error) {
	if ctx.Err() != nil || offset < 0 || offset > s.size {
		return nil, domain.ErrUnavailable
	}
	return io.NopCloser(io.NewSectionReader(s.file, offset, s.size-offset)), nil
}

func verifiedObjectSnapshot(ctx context.Context, r *rangeReader) (*verifiedSnapshot, error) {
	if !sealUsable(r.object) {
		return nil, fmt.Errorf("%w: attachment integrity seal unavailable", domain.ErrUnavailable)
	}
	weight := crypto.CiphertextSize(r.object.size)
	if err := spoolBudget.Acquire(ctx, weight); err != nil {
		return nil, fmt.Errorf("%w: %w", domain.ErrUnavailable, err)
	}
	s, err := captureVerifiedSnapshot(ctx, r)
	if err != nil {
		spoolBudget.Release(weight)
		return nil, err
	}
	s.weight = weight
	return s, nil
}

func captureVerifiedSnapshot(ctx context.Context, r *rangeReader) (*verifiedSnapshot, error) {
	body, err := openStoredObject(ctx, r.objects, r.logger, r.object)
	if err != nil {
		return nil, err
	}
	defer func() { _ = body.Close() }()
	f, err := os.CreateTemp("", "nchat-verified-*")
	if err != nil {
		return nil, domain.ErrUnavailable
	}
	if err := os.Remove(f.Name()); err != nil {
		_ = f.Close()
		return nil, domain.ErrUnavailable
	}
	if err := verifySnapshotStream(ctx, f, body, r.object, r.dataKey, r.objectID); err != nil {
		_ = f.Close()
		return nil, err
	}
	return &verifiedSnapshot{file: f, size: crypto.CiphertextSize(r.object.size)}, nil
}

func verifySnapshotStream(ctx context.Context, dst io.Writer, src io.Reader, object encryptedObject, key []byte, id uuid.UUID) error {
	size := crypto.CiphertextSize(object.size)
	// One extra byte is sufficient for the NCF1 reader to reject trailing data.
	ciphertext := io.TeeReader(io.LimitReader(src, size+1), dst)
	plain, err := crypto.NewDecryptingReader(ciphertext, key, id, object.size)
	if err != nil {
		return domain.ErrUnavailable
	}
	h := sha256.New()
	count, err := io.Copy(h, plain)
	if err != nil || ctx.Err() != nil || count != object.size || !bytes.Equal(h.Sum(nil), object.digest) {
		return fmt.Errorf("%w: attachment integrity verification failed", domain.ErrUnavailable)
	}
	return nil
}
