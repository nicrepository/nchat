package storage

import (
	"context"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

// PGXLegacyResealStore reads the unsealed backlog and requeues one attachment at
// a time through files.reseal_legacy_attachment (migration 000026). It runs as
// the ingest identity; the function, not this code, enforces every rule.
type PGXLegacyResealStore struct{ pool Pool }

func NewPGXLegacyResealStore(pool Pool) *PGXLegacyResealStore {
	return &PGXLegacyResealStore{pool: pool}
}

const listLegacyResealCandidatesQuery = `
	SELECT id::text, workspace_id::text, storage_object_key, original_filename, COALESCE(declared_mime, ''),
	       size_bytes, wrapped_dek, kek_key_id, envelope_version, dek_wrap_version, created_at
	  FROM files.attachments
	 WHERE status = 'clean' AND scan_content_sha256 IS NULL AND deleted_at IS NULL
	   AND ($1::timestamptz IS NULL OR (created_at, id) < ($1::timestamptz, $2::uuid))
	 ORDER BY created_at DESC, id DESC
	 LIMIT $3`

var _ service.LegacyResealStore = (*PGXLegacyResealStore)(nil)

func (s *PGXLegacyResealStore) ListLegacyResealCandidates(
	ctx context.Context, after *service.LegacyCursor, limit int,
) ([]service.LegacyCandidate, error) {
	if s == nil || s.pool == nil {
		return nil, domain.ErrDependenciesUnavailable
	}
	var at, id any
	if after != nil {
		at, id = after.CreatedAt, after.ID
	}
	rows, err := s.pool.Query(ctx, listLegacyResealCandidatesQuery, at, id, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []service.LegacyCandidate
	for rows.Next() {
		var c service.LegacyCandidate
		var envelope, wrap int16
		if err := rows.Scan(&c.ID, &c.WorkspaceID, &c.ObjectKey, &c.Filename, &c.DeclaredMIME,
			&c.Size, &c.WrappedDEK, &c.KEKKeyID, &envelope, &wrap, &c.CreatedAt); err != nil {
			return nil, err
		}
		c.EnvelopeVersion, c.KeyWrapVersion = int(envelope), int(wrap)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *PGXLegacyResealStore) ResealLegacyAttachment(ctx context.Context, r service.LegacyReseal) (string, error) {
	if s == nil || s.pool == nil {
		return "", domain.ErrDependenciesUnavailable
	}
	var outcome string
	err := s.pool.QueryRow(ctx,
		`SELECT files.reseal_legacy_attachment($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`,
		r.ID, r.WorkspaceID, r.Digest, r.Size, r.PolicyVersion, r.FormatID, r.DetectedMIME,
	).Scan(&outcome)
	return outcome, err
}

func (s *PGXLegacyResealStore) CountPendingScans(ctx context.Context) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, domain.ErrDependenciesUnavailable
	}
	var n int64
	err := s.pool.QueryRow(ctx, countPendingScansQuery).Scan(&n)
	return n, err
}
