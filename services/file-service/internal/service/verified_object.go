package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

type encryptedObjectReader interface {
	Open(context.Context, string) (io.ReadCloser, error)
	OpenRange(context.Context, string, int64) (io.ReadCloser, error)
}

// Bound spool usage to four originals per process, independently of requests.
// The temporary file contains only the already-encrypted NCF1 stream.
var verifiedObjectSlots = make(chan struct{}, 4)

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
	file *os.File
	size int64
}

func (s *verifiedSnapshot) Close() error {
	err := s.file.Close()
	<-verifiedObjectSlots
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
	select {
	case verifiedObjectSlots <- struct{}{}:
	default:
		return nil, domain.ErrUnavailable
	}
	s, err := captureVerifiedSnapshot(ctx, r)
	if err != nil {
		<-verifiedObjectSlots
	}
	return s, err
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
