package service

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

// LegacyCandidate is a clean attachment approved before the receipt authority
// (migration 000023): it carries no content seal, so with receipts active it
// cannot be delivered until it goes back through the scan pipeline.
type LegacyCandidate struct {
	ID              string
	WorkspaceID     string
	ObjectKey       string
	Filename        string
	DeclaredMIME    string
	Size            int64
	WrappedDEK      []byte
	KEKKeyID        string
	EnvelopeVersion int
	KeyWrapVersion  int
	CreatedAt       time.Time
}

// LegacyReseal is what an upload would have recorded at finalization: the
// SHA-256 of the authenticated plaintext and the format the current policy
// identifies. files.reseal_legacy_attachment stores it and requeues the row.
type LegacyReseal struct {
	ID            string
	WorkspaceID   string
	Digest        []byte
	Size          int64
	PolicyVersion int
	FormatID      string
	DetectedMIME  string
}

// LegacyCursor is the keyset position, newest first.
type LegacyCursor struct {
	CreatedAt time.Time
	ID        string
}

type LegacyResealStore interface {
	ListLegacyResealCandidates(ctx context.Context, after *LegacyCursor, limit int) ([]LegacyCandidate, error)
	ResealLegacyAttachment(ctx context.Context, r LegacyReseal) (string, error)
	CountPendingScans(ctx context.Context) (int64, error)
}

// LegacyResealReport counts outcomes. Refused are files the current policy
// would not accept at upload; they stay as they are for an explicit decision.
type LegacyResealReport struct {
	Seen, Resealed, AlreadySealed, Skipped, Missing, Refused, Failed int
}

type LegacyResealer struct {
	objects  encryptedObjectReader
	keys     *crypto.Keyring
	store    LegacyResealStore
	profiles filepolicy.Profiles
	logger   *slog.Logger

	// DryRun computes seals and policy decisions without writing anything.
	DryRun bool
	// Limit stops after this many candidates (0 = all).
	Limit int
	// MaxPending keeps the scan queue short so user uploads are never queued
	// behind the backlog: requeue only while fewer attachments are pending.
	MaxPending int64
	// Wait is how long to sleep while the queue is at MaxPending.
	Wait time.Duration
}

var errLegacyRefused = errors.New("legacy attachment refused by the current file policy")

func NewLegacyResealer(objects encryptedObjectReader, keys *crypto.Keyring, store LegacyResealStore,
	profiles filepolicy.Profiles, logger *slog.Logger) *LegacyResealer {
	return &LegacyResealer{objects: objects, keys: keys, store: store, profiles: profiles, logger: logger,
		MaxPending: 10, Wait: 5 * time.Second}
}

// Prepare decrypts the stored object (NCF1 chunks are authenticated, so a
// successful read proves file-service wrote these exact bytes under this key
// binding), hashes the whole plaintext and inspects it as an upload would.
func (r *LegacyResealer) Prepare(ctx context.Context, c LegacyCandidate) (LegacyReseal, error) {
	content, err := openEncryptedObject(ctx, r.keys, r.objects, r.logger, encryptedObject{
		objectID: c.ID, workspaceID: c.WorkspaceID, objectKey: c.ObjectKey, size: c.Size,
		wrappedDEK: c.WrappedDEK, kekKeyID: c.KEKKeyID,
		envelopeVersion: c.EnvelopeVersion, keyWrapVersion: c.KeyWrapVersion,
	})
	if err != nil {
		return LegacyReseal{}, fmt.Errorf("open legacy object: %w", err)
	}
	defer func() { _ = content.Close() }()
	digest := sha256.New()
	n, err := io.Copy(digest, content)
	if err != nil {
		return LegacyReseal{}, fmt.Errorf("read legacy object: %w", err)
	}
	if n != c.Size {
		return LegacyReseal{}, fmt.Errorf("legacy object size %d differs from recorded %d", n, c.Size)
	}
	if _, err := content.Seek(0, io.SeekStart); err != nil {
		return LegacyReseal{}, fmt.Errorf("rewind legacy object: %w", err)
	}
	inspectCtx, cancel := context.WithTimeout(ctx, filepolicy.InspectionTimeout(c.Size, c.Filename))
	defer cancel()
	result, err := filepolicy.Inspect(inspectCtx, sequentialInspection(content), c.Size, c.Filename, c.DeclaredMIME, r.profiles)
	if err != nil {
		return LegacyReseal{}, fmt.Errorf("inspect legacy object: %w", err)
	}
	if result.Decision != filepolicy.Allow {
		return LegacyReseal{}, fmt.Errorf("%w: %s (%s)", errLegacyRefused, result.Code, result.Detail)
	}
	return LegacyReseal{
		ID: c.ID, WorkspaceID: c.WorkspaceID, Digest: digest.Sum(nil), Size: c.Size,
		PolicyVersion: filepolicy.Version, FormatID: string(result.Format.ID), DetectedMIME: result.Format.MIME,
	}, nil
}

// Run walks the backlog newest first, so recent conversations come back first.
func (r *LegacyResealer) Run(ctx context.Context) (LegacyResealReport, error) {
	var report LegacyResealReport
	var cursor *LegacyCursor
	for {
		batch, err := r.store.ListLegacyResealCandidates(ctx, cursor, 100)
		if err != nil {
			return report, err
		}
		if len(batch) == 0 {
			return report, nil
		}
		for _, c := range batch {
			if r.Limit > 0 && report.Seen >= r.Limit {
				return report, nil
			}
			cursor = &LegacyCursor{CreatedAt: c.CreatedAt, ID: c.ID}
			report.Seen++
			if err := r.one(ctx, c, &report); err != nil {
				return report, err
			}
		}
	}
}

func (r *LegacyResealer) one(ctx context.Context, c LegacyCandidate, report *LegacyResealReport) error {
	reseal, err := r.Prepare(ctx, c)
	switch {
	case errors.Is(err, errLegacyRefused):
		report.Refused++
		r.logger.Warn("legacy attachment refused by policy", "attachment_id", c.ID, "reason", err.Error())
		return nil
	case err != nil:
		if ctx.Err() != nil {
			return ctx.Err()
		}
		report.Failed++
		r.logger.Error("legacy attachment could not be prepared", "attachment_id", c.ID, "error", err.Error())
		return nil
	}
	if r.DryRun {
		report.Resealed++
		return nil
	}
	if err := r.waitForQueue(ctx); err != nil {
		return err
	}
	outcome, err := r.store.ResealLegacyAttachment(ctx, reseal)
	if err != nil {
		report.Failed++
		r.logger.Error("legacy reseal refused by the database", "attachment_id", c.ID, "error", err.Error())
		return nil
	}
	switch outcome {
	case "resealed":
		report.Resealed++
	case "sealed":
		report.AlreadySealed++
	case "missing":
		report.Missing++
	default:
		report.Skipped++
	}
	return nil
}

func (r *LegacyResealer) waitForQueue(ctx context.Context) error {
	if r.MaxPending <= 0 {
		return nil
	}
	for {
		pending, err := r.store.CountPendingScans(ctx)
		if err != nil {
			return err
		}
		if pending < r.MaxPending {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(r.Wait):
		}
	}
}
