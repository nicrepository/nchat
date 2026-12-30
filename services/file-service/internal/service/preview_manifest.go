package service

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

// previewPageDimensionReader is optionally implemented by attachment stores
// that persist per-page preview pixel dimensions (issue #1206).
type previewPageDimensionReader interface {
	ListPreviewPageDimensions(ctx context.Context, attachmentID string) ([]domain.PreviewManifestPage, error)
}

// previewTextLayerReader is optionally implemented by attachment stores that
// keep the text of a rendered document (issue #1208).
type previewTextLayerReader interface {
	HasPreviewTextLayer(ctx context.Context, attachmentID string) (bool, error)
}

// DocumentPreviewInfo carries the bounded metadata served by /document-preview,
// including optional per-page dimensions for stable PDF virtualization (#1206).
type DocumentPreviewInfo struct {
	AttachmentID string
	ContentType  string
	PageCount    int
	Pages        []domain.PreviewManifestPage
	// TextLayer reports whether the document's text can be selected and searched.
	TextLayer bool
}

// DocumentPreviewManifest returns navigation metadata and known page dimensions
// for an authorized, malware-cleared, ready preview in one authorized lookup.
func (s *AttachmentService) DocumentPreviewManifest(
	ctx context.Context, input AttachmentAuthInput,
) (DocumentPreviewInfo, error) {
	if !s.Ready() {
		return DocumentPreviewInfo{}, domain.ErrDependenciesUnavailable
	}
	record, err := s.downloadableAttachment(ctx, input)
	if err != nil {
		return DocumentPreviewInfo{}, err
	}
	if record.PreviewStatus != domain.PreviewStatusReady {
		return DocumentPreviewInfo{}, domain.ErrPreviewUnavailable
	}
	pageCount := record.PreviewPageCount
	if pageCount < 1 {
		pageCount = 1
	}
	info := DocumentPreviewInfo{
		AttachmentID: record.ID,
		ContentType:  record.PreviewContentType,
		PageCount:    pageCount,
	}
	if record.PreviewContentType == domain.PreviewContentTypeSheet {
		return info, nil
	}
	if info.Pages, err = s.previewPageDimensions(ctx, record); err != nil {
		return DocumentPreviewInfo{}, err
	}
	if info.TextLayer, err = s.hasPreviewTextLayer(ctx, record.ID); err != nil {
		return DocumentPreviewInfo{}, err
	}
	return info, nil
}

func (s *AttachmentService) hasPreviewTextLayer(ctx context.Context, attachmentID string) (bool, error) {
	reader, ok := s.store.(previewTextLayerReader)
	if !ok {
		return false, nil
	}
	return reader.HasPreviewTextLayer(ctx, attachmentID)
}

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
	if manifest.PreviewStatus == domain.PreviewLifecycleAvailable && manifest.PreviewKind == domain.PreviewKindDocument {
		dims, err := s.previewPageDimensions(ctx, record)
		if err != nil {
			return domain.PreviewManifest{}, err
		}
		applyManifestPageDimensions(&manifest, dims)
	}
	if err := manifest.Validate(); err != nil {
		return domain.PreviewManifest{}, err
	}
	return manifest, nil
}

func (s *AttachmentService) previewPageDimensions(
	ctx context.Context, record StoredAttachment,
) ([]domain.PreviewManifestPage, error) {
	var pages []domain.PreviewManifestPage
	if record.PreviewWidth > 0 && record.PreviewHeight > 0 {
		pages = append(pages, domain.PreviewManifestPage{
			Number: 1,
			Width:  record.PreviewWidth,
			Height: record.PreviewHeight,
		})
	}
	if record.PreviewPageCount <= 1 {
		return pages, nil
	}
	reader, ok := s.store.(previewPageDimensionReader)
	if !ok {
		return pages, nil
	}
	extra, err := reader.ListPreviewPageDimensions(ctx, record.ID)
	if err != nil {
		return nil, err
	}
	for _, page := range extra {
		if page.Number >= 2 && page.Number <= record.PreviewPageCount && page.Width > 0 && page.Height > 0 {
			pages = append(pages, page)
		}
	}
	return pages, nil
}

func applyManifestPageDimensions(manifest *domain.PreviewManifest, dims []domain.PreviewManifestPage) {
	if len(dims) == 0 || len(manifest.Pages) == 0 {
		return
	}
	byNumber := make(map[int]domain.PreviewManifestPage, len(dims))
	for _, d := range dims {
		byNumber[d.Number] = d
	}
	for i := range manifest.Pages {
		if d, ok := byNumber[manifest.Pages[i].Number]; ok {
			manifest.Pages[i].Width = d.Width
			manifest.Pages[i].Height = d.Height
		}
	}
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
		if record.PreviewWidth > 0 && record.PreviewHeight > 0 {
			manifest.Width = record.PreviewWidth
			manifest.Height = record.PreviewHeight
		}
		manifest.Variants = []domain.PreviewVariant{
			domain.PreviewVariantThumbnail,
			domain.PreviewVariantTimeline,
			domain.PreviewVariantViewer,
		}
	case domain.PreviewKindSpreadsheet:
		for i := range max(1, record.PreviewPageCount) {
			number := strconv.Itoa(i + 1)
			manifest.Sheets = append(manifest.Sheets, domain.PreviewManifestSheet{ID: number, Name: "Planilha " + number})
		}
	}
}
