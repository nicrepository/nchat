package service

import (
	"context"
	"strings"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

// PreviewManifest builds the unified v1 preview manifest for an authorized,
// malware-cleared attachment, evaluating scan state, capability taxonomy, and
// preview retention/expiration on the server.
func (s *AttachmentService) PreviewManifest(
	ctx context.Context, input AttachmentAuthInput,
) (domain.PreviewManifest, error) {
	if !s.Ready() {
		return domain.PreviewManifest{}, domain.ErrDependenciesUnavailable
	}
	record, err := s.downloadableAttachment(ctx, input)
	if err != nil {
		return domain.PreviewManifest{}, err
	}
	manifest := buildPreviewManifest(record, time.Now().UTC())
	if err := manifest.Validate(); err != nil {
		return domain.PreviewManifest{}, err
	}
	return manifest, nil
}

func buildPreviewManifest(record StoredAttachment, now time.Time) domain.PreviewManifest {
	capability := domain.ClassifyPreviewCapability(domain.PreviewCapabilityInput{
		DetectedMIME:  record.DetectedMIME,
		FormatID:      filepolicy.FormatID(record.FormatID),
		PolicyVersion: record.PolicyVersion,
		Size:          record.Size,
	})
	status := resolveManifestLifecycleStatus(record, now)
	kind := resolveManifestKind(record, capability)

	manifest := domain.PreviewManifest{
		SchemaVersion: domain.PreviewManifestSchemaVersion,
		AttachmentID:  record.ID,
		PreviewStatus: status,
		PreviewKind:   kind,
		MIMEType:      domain.NormalizeDetectedMIME(record.DetectedMIME),
		FileName:      record.Filename,
		Size:          record.Size,
	}
	if status == domain.PreviewLifecycleAvailable {
		populateManifestDetails(&manifest, record)
	}
	return manifest
}

func resolveManifestLifecycleStatus(record StoredAttachment, now time.Time) domain.PreviewLifecycleStatus {
	if record.PreviewLifecycleStatus == domain.PreviewLifecycleExpired {
		return domain.PreviewLifecycleExpired
	}
	if record.PreviewStatus == domain.PreviewStatusReady && !record.PreviewExpiresAt.IsZero() && !record.PreviewExpiresAt.After(now) {
		return domain.PreviewLifecycleExpired
	}
	if record.PreviewLifecycleStatus.Valid() {
		return record.PreviewLifecycleStatus
	}
	switch record.PreviewStatus {
	case domain.PreviewStatusReady:
		return domain.PreviewLifecycleAvailable
	case domain.PreviewStatusUnsupported:
		return domain.PreviewLifecycleBlocked
	case domain.PreviewStatusFailed:
		return domain.PreviewLifecycleFailed
	default:
		return domain.PreviewLifecyclePending
	}
}

func resolveManifestKind(record StoredAttachment, capability domain.PreviewCapability) domain.PreviewKind {
	if capability != domain.PreviewCapabilityFull {
		return domain.PreviewKindNone
	}
	mime := domain.NormalizeDetectedMIME(record.DetectedMIME)
	if strings.HasPrefix(mime, "image/") {
		return domain.PreviewKindImage
	}
	if record.PreviewContentType == domain.PreviewContentTypeSheet || isSpreadsheetMIME(mime) {
		return domain.PreviewKindSpreadsheet
	}
	return domain.PreviewKindDocument
}

func isSpreadsheetMIME(mime string) bool {
	return mime == "text/csv" ||
		mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
		mime == "application/vnd.oasis.opendocument.spreadsheet"
}

func populateManifestDetails(manifest *domain.PreviewManifest, record StoredAttachment) {
	switch manifest.PreviewKind {
	case domain.PreviewKindDocument:
		pageCount := record.PreviewPageCount
		if pageCount < 1 {
			pageCount = 1
		}
		pages := make([]domain.PreviewManifestPage, pageCount)
		for i := range pages {
			pages[i] = domain.PreviewManifestPage{Number: i + 1}
		}
		manifest.PageCount = pageCount
		manifest.Pages = pages
	case domain.PreviewKindImage:
		manifest.Variants = []domain.PreviewVariant{
			domain.PreviewVariantThumbnail,
			domain.PreviewVariantTimeline,
			domain.PreviewVariantViewer,
		}
	case domain.PreviewKindSpreadsheet:
		manifest.Sheets = []domain.PreviewManifestSheet{{ID: "1", Name: "Planilha"}}
	}
}
