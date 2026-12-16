package domain

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// PreviewManifestSchemaVersion is the current version of the unified
// attachment preview manifest contract.
const PreviewManifestSchemaVersion = 1

const maxManifestFieldLength = 255

// PreviewKind identifies which unified viewer renderer handles the attachment.
type PreviewKind string

const (
	PreviewKindImage       PreviewKind = "image"
	PreviewKindDocument    PreviewKind = "document"
	PreviewKindSpreadsheet PreviewKind = "spreadsheet"
	PreviewKindText        PreviewKind = "text"
	PreviewKindNone        PreviewKind = "none"
)

// Valid reports whether k is one of the closed unified manifest kinds.
func (k PreviewKind) Valid() bool {
	switch k {
	case PreviewKindImage, PreviewKindDocument, PreviewKindSpreadsheet, PreviewKindText, PreviewKindNone:
		return true
	default:
		return false
	}
}

// PreviewVariant names an authenticated image rendering profile served by
// file-service, never a public or pre-signed URL.
type PreviewVariant string

const (
	PreviewVariantThumbnail PreviewVariant = "thumbnail"
	PreviewVariantTimeline  PreviewVariant = "timeline"
	PreviewVariantViewer    PreviewVariant = "viewer"
)

// Valid reports whether v is a supported image preview variant.
func (v PreviewVariant) Valid() bool {
	switch v {
	case PreviewVariantThumbnail, PreviewVariantTimeline, PreviewVariantViewer:
		return true
	default:
		return false
	}
}

// PreviewManifestPage describes a single rendered page's dimensions for
// continuous-scroll virtualization without leaking storage paths.
type PreviewManifestPage struct {
	Number int `json:"number"`
	Width  int `json:"width,omitempty"`
	Height int `json:"height,omitempty"`
}

// PreviewManifestSheet describes a single read-only spreadsheet tab.
type PreviewManifestSheet struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// PreviewManifest is the versioned, authenticated preview contract shared
// across backend and frontend without exposing storage keys, DEKs, or URLs.
type PreviewManifest struct {
	SchemaVersion int                    `json:"schema_version"`
	AttachmentID  string                 `json:"attachment_id"`
	PreviewStatus PreviewLifecycleStatus `json:"preview_status"`
	PreviewKind   PreviewKind            `json:"preview_kind"`
	MIMEType      string                 `json:"mime_type"`
	FileName      string                 `json:"file_name"`
	Size          int64                  `json:"size"`
	PageCount     int                    `json:"page_count,omitempty"`
	Pages         []PreviewManifestPage  `json:"pages,omitempty"`
	Width         int                    `json:"width,omitempty"`
	Height        int                    `json:"height,omitempty"`
	Variants      []PreviewVariant       `json:"variants,omitempty"`
	Sheets        []PreviewManifestSheet `json:"sheets,omitempty"`
}

// Validate enforces all structural and security invariants of the v1 manifest
// contract.
func (m PreviewManifest) Validate() error {
	if err := validateManifestEnvelope(m); err != nil {
		return err
	}
	switch m.PreviewKind {
	case PreviewKindDocument:
		return validateDocumentManifest(m)
	case PreviewKindImage:
		return validateImageManifest(m)
	case PreviewKindSpreadsheet:
		return validateSpreadsheetManifest(m)
	case PreviewKindText, PreviewKindNone:
		return ensureNoKindSubfields(m)
	default:
		return fmt.Errorf("%w: unsupported preview kind", ErrInvalidInput)
	}
}

func validateManifestEnvelope(m PreviewManifest) error {
	if m.SchemaVersion != PreviewManifestSchemaVersion {
		return fmt.Errorf("%w: unsupported schema version", ErrInvalidInput)
	}
	if _, err := uuid.Parse(m.AttachmentID); err != nil {
		return fmt.Errorf("%w: invalid attachment id", ErrInvalidInput)
	}
	if !m.PreviewStatus.Valid() {
		return fmt.Errorf("%w: invalid preview status", ErrInvalidInput)
	}
	if !m.PreviewKind.Valid() {
		return fmt.Errorf("%w: invalid preview kind", ErrInvalidInput)
	}
	if !isSafeHeaderText(m.MIMEType) || strings.TrimSpace(m.MIMEType) == "" {
		return fmt.Errorf("%w: invalid mime type", ErrInvalidInput)
	}
	if !isSafeOptionalText(m.FileName) {
		return fmt.Errorf("%w: invalid file name", ErrInvalidInput)
	}
	if m.Size < 0 {
		return fmt.Errorf("%w: negative attachment size", ErrInvalidInput)
	}
	return nil
}

func validateDocumentManifest(m PreviewManifest) error {
	if len(m.Sheets) > 0 || len(m.Variants) > 0 || m.Width != 0 || m.Height != 0 {
		return fmt.Errorf("%w: document manifest contains incompatible fields", ErrInvalidInput)
	}
	if m.PageCount < 0 || len(m.Pages) > m.PageCount {
		return fmt.Errorf("%w: invalid document page count", ErrInvalidInput)
	}
	prev := 0
	for _, page := range m.Pages {
		if page.Number <= prev {
			return fmt.Errorf("%w: page numbers must be strictly increasing", ErrInvalidInput)
		}
		if err := validateDimensions(page.Width, page.Height); err != nil {
			return err
		}
		prev = page.Number
	}
	return nil
}

func validateImageManifest(m PreviewManifest) error {
	if m.PageCount != 0 || len(m.Pages) > 0 || len(m.Sheets) > 0 {
		return fmt.Errorf("%w: image manifest contains incompatible fields", ErrInvalidInput)
	}
	if err := validateDimensions(m.Width, m.Height); err != nil {
		return err
	}
	seen := make(map[PreviewVariant]struct{}, len(m.Variants))
	for _, variant := range m.Variants {
		if !variant.Valid() {
			return fmt.Errorf("%w: invalid preview variant", ErrInvalidInput)
		}
		if _, duplicate := seen[variant]; duplicate {
			return fmt.Errorf("%w: duplicate preview variant", ErrInvalidInput)
		}
		seen[variant] = struct{}{}
	}
	return nil
}

func validateSpreadsheetManifest(m PreviewManifest) error {
	if m.PageCount != 0 || len(m.Pages) > 0 || len(m.Variants) > 0 || m.Width != 0 || m.Height != 0 {
		return fmt.Errorf("%w: spreadsheet manifest contains incompatible fields", ErrInvalidInput)
	}
	seen := make(map[string]struct{}, len(m.Sheets))
	for _, sheet := range m.Sheets {
		if !isSafeSheetField(sheet.ID) || hasURLScheme(sheet.ID) || !isSafeSheetField(sheet.Name) {
			return fmt.Errorf("%w: invalid spreadsheet sheet metadata", ErrInvalidInput)
		}
		if _, duplicate := seen[sheet.ID]; duplicate {
			return fmt.Errorf("%w: duplicate sheet id", ErrInvalidInput)
		}
		seen[sheet.ID] = struct{}{}
	}
	return nil
}

func ensureNoKindSubfields(m PreviewManifest) error {
	if m.PageCount != 0 || len(m.Pages) > 0 || len(m.Sheets) > 0 || len(m.Variants) > 0 || m.Width != 0 || m.Height != 0 {
		return fmt.Errorf("%w: manifest kind forbids page, image, or sheet metadata", ErrInvalidInput)
	}
	return nil
}

func validateDimensions(width, height int) error {
	if width < 0 || height < 0 || (width == 0) != (height == 0) {
		return fmt.Errorf("%w: dimensions must both be zero or positive", ErrInvalidInput)
	}
	return nil
}

func isSafeSheetField(value string) bool {
	return strings.TrimSpace(value) != "" && isSafeHeaderText(value)
}

func isSafeOptionalText(value string) bool {
	if value == "" {
		return true
	}
	return isSafeHeaderText(value)
}

func isSafeHeaderText(value string) bool {
	if len(value) > maxManifestFieldLength || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func hasURLScheme(value string) bool {
	lower := strings.ToLower(strings.TrimSpace(value))
	return strings.Contains(lower, "://") || strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "data:")
}
