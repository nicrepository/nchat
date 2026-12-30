package domain

import (
	"errors"
	"mime"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

// ErrPreviewUnavailable is returned for an attachment the caller may read but
// whose preview is not servable: still being generated, never supported, or
// failed. It is deliberately one error and not three — the client learns which
// of the three it is from the attachment's own metadata, so the content route
// never has to describe internal state to decide what the UI should draw.
var ErrPreviewUnavailable = errors.New("attachment preview not available")

// PreviewStatus is the lifecycle of an attachment's inline preview (RF-31).
// The client never supplies it, exactly like Status.
type PreviewStatus string

type PreviewLifecycleStatus string

const (
	PreviewLifecyclePending    PreviewLifecycleStatus = "pending"
	PreviewLifecycleScanning   PreviewLifecycleStatus = "scanning"
	PreviewLifecycleGenerating PreviewLifecycleStatus = "generating"
	PreviewLifecycleAvailable  PreviewLifecycleStatus = "available"
	PreviewLifecycleFailed     PreviewLifecycleStatus = "failed"
	PreviewLifecycleBlocked    PreviewLifecycleStatus = "blocked"
	PreviewLifecycleExpired    PreviewLifecycleStatus = "expired"
)

func (s PreviewLifecycleStatus) Valid() bool {
	switch s {
	case PreviewLifecyclePending, PreviewLifecycleScanning, PreviewLifecycleGenerating,
		PreviewLifecycleAvailable, PreviewLifecycleFailed, PreviewLifecycleBlocked,
		PreviewLifecycleExpired:
		return true
	default:
		return false
	}
}

func (s PreviewLifecycleStatus) CanTransitionTo(next PreviewLifecycleStatus) bool {
	switch s {
	case PreviewLifecyclePending:
		return next == PreviewLifecycleScanning || next == PreviewLifecycleGenerating || next == PreviewLifecycleBlocked
	case PreviewLifecycleScanning:
		return next == PreviewLifecyclePending || next == PreviewLifecycleBlocked
	case PreviewLifecycleGenerating:
		return next == PreviewLifecycleAvailable || next == PreviewLifecycleFailed || next == PreviewLifecycleBlocked
	case PreviewLifecycleAvailable:
		return next == PreviewLifecycleExpired || next == PreviewLifecycleBlocked
	case PreviewLifecycleFailed, PreviewLifecycleExpired:
		return next == PreviewLifecyclePending
	default:
		return false
	}
}

const (
	// PreviewStatusPending is the state a previewable attachment finishes its
	// upload in. It is the worker's queue: nothing else selects rows.
	PreviewStatusPending PreviewStatus = "pending"
	// PreviewStatusReady means a preview object exists and may be served, if
	// the attachment itself may be served.
	PreviewStatusReady PreviewStatus = "ready"
	// PreviewStatusUnsupported is an expected absence: this content has no
	// renderer, or is outside the limits this service is willing to spend on
	// one. The client draws an icon and a download button, not an error.
	PreviewStatusUnsupported PreviewStatus = "unsupported"
	// PreviewStatusFailed is an operational failure: the content claimed a
	// supported type and could not be rendered, or the pipeline gave up after
	// its retries. The attachment itself is unaffected.
	PreviewStatusFailed PreviewStatus = "failed"
)

// Valid reports whether the status is one of the closed set the CHECK allows.
func (s PreviewStatus) Valid() bool {
	switch s {
	case PreviewStatusPending, PreviewStatusReady, PreviewStatusUnsupported, PreviewStatusFailed:
		return true
	default:
		return false
	}
}

// Servable reports whether a preview object may be streamed. Readiness is
// necessary and never sufficient: the attachment's own Status.Downloadable
// decides first, so a preview can never outrun the malware scan.
func (s PreviewStatus) Servable() bool {
	return s == PreviewStatusReady
}

// Terminal reports whether the worker is done with this row. A terminal state
// is never re-queued by this build; regenerating is an explicit operation.
func (s PreviewStatus) Terminal() bool {
	return s == PreviewStatusReady || s == PreviewStatusUnsupported || s == PreviewStatusFailed
}

// Preview content types. Every preview is one of these two, decided by the
// server and recorded per attachment/page (preview_content_type / content_type,
// migration 000017) — never inferred from the uploaded file's own declared or
// detected type. That is what makes serving a preview inline safe: the bytes
// are always either a re-encoded raster or this service's own bounded JSON
// table shape, never the uploaded file, so an HTML, SVG or script upload
// cannot become a preview a browser would execute.
const (
	// PreviewContentTypeJPEG is every raster preview: images, and every page
	// of a rendered PDF.
	PreviewContentTypeJPEG = "image/jpeg"
	// PreviewContentTypeSheet is a spreadsheet/CSV preview: one bounded JSON
	// document for each tab (columns, rows, truncation flags — see
	// internal/preview/sheet.go), never arbitrary JSON. A private,
	// versioned type rather than a bare application/json, so a client
	// dispatches on it without ambiguity about whose shape it is.
	PreviewContentTypeSheet = "application/vnd.nchat.preview-sheet+json"
	// PreviewContentTypeTextLayer is the text of a rendered document, positioned
	// over its pages (issue #1208). It never is a page: it accompanies them, in
	// its own slot, so PreviewContentTypeValid does not list it.
	PreviewContentTypeTextLayer = "application/vnd.nchat.preview-text-layer+json"
)

// PreviewTextLayerSlot is the page_number the text layer is stored under. Pages
// start at 1, so it can never be asked for as a page.
const PreviewTextLayerSlot = 0

// PreviewContentTypeValid reports whether t is one of the two content types the
// preview_content_type/content_type CHECK constraints allow.
func PreviewContentTypeValid(t string) bool {
	return t == PreviewContentTypeJPEG || t == PreviewContentTypeSheet
}

// Preview generation limits. They are constants rather than configuration: they
// bound how much CPU and memory one hostile file may cost, and an operator who
// could raise them could turn a single upload into a denial of service.
const (
	// MaxPreviewSourceBytes is the largest plaintext this service will read
	// back to render a preview. Beyond it the attachment is left without one
	// rather than pulling hundreds of megabytes through a worker.
	MaxPreviewSourceBytes = 20 << 20

	// MaxPreviewSourcePixels bounds the decoded image before it is decoded.
	// It is checked against the header alone, so a 100000x100000 PNG — a few
	// hundred kilobytes compressed, 40 GB decoded — is refused without ever
	// allocating a pixel.
	MaxPreviewSourcePixels = 40_000_000

	// MaxPreviewDimension is the longest edge of the produced thumbnail. The
	// aspect ratio is preserved, so this bounds the output on both axes.
	// 1280 puts a 16:9 source at exactly 1280x720 — 720p on the long edge —
	// which is the floor a document preview needs to stay legible when a user
	// zooms in, not just recognisable as a thumbnail.
	MaxPreviewDimension = 1280

	// PreviewJPEGQuality is the encoder quality. 80 is the usual trade-off; at
	// 1280px a preview lands in the hundreds of kilobytes rather than tens.
	PreviewJPEGQuality = 80

	// MaxPreviewPDFPages bounds how many pages of one PDF this service will
	// ever render and store. It is a cost ceiling, not a product limit: it
	// keeps a 400-page report's whole render inside the one job that already
	// renders its cover, instead of multiplying the job's cost by the
	// document's length. A PDF longer than this is previewed up to the cap;
	// the rest is reachable only through the full download.
	MaxPreviewPDFPages = 20

	// MaxPreviewSheets bounds how many tabs of one workbook are read. Each is a
	// page of the preview, like a page of a PDF.
	MaxPreviewSheets = 20

	// MaxPreviewSheetRows bounds how many rows of one sheet this service will
	// ever read and store. A row beyond this is reachable only through the full
	// download. The client draws only the rows on screen, so this is a cost of
	// parsing and transfer, not of drawing.
	MaxPreviewSheetRows = 5000

	// MaxPreviewSheetColumns bounds how many columns of each row are read. A
	// hostile file with an enormous number of columns on one line is a
	// memory-exhaustion vector distinct from row count, and is bounded
	// independently of it.
	MaxPreviewSheetColumns = 100

	// MaxPreviewSheetBytes and MaxPreviewWorkbookBytes bound the encoded cells of
	// one sheet and of all of them. Rows, columns and cell length multiply to
	// hundreds of megabytes, and a few bytes of "repeat this" reach all three.
	MaxPreviewSheetBytes    = 2 << 20
	MaxPreviewWorkbookBytes = 8 << 20

	// MaxPreviewCellBytes bounds one cell's rendered length, so a single
	// absurdly long field cannot make one row cost as much as the whole row
	// limit.
	MaxPreviewCellBytes = 2048
)

// previewableMIMEs is the allowlist of *detected* content types that have a
// renderer. It is an allowlist on purpose: a type that is not named here is
// never handed to a decoder, so adding a format is a deliberate act.
//
// image/webp is absent: the standard library has no webp decoder and this
// change adds no dependency for one.
//
// # Why text/plain and application/zip, not text/csv or the XLSX MIME
//
// This allowlist is checked against the *coarse* sniff — net/http.
// DetectContentType — at upload finalisation, and that detector has no
// signature for CSV or for any OOXML subtype: it can only ever produce
// text/plain for delimited text (CSV included, indistinguishable from any
// other readable text by content alone) and application/zip for any
// zip-shaped file (XLSX included, indistinguishable at this layer from
// DOCX, PPTX, ODT/ODS/ODP, or an arbitrary .zip). Allowlisting the specific
// strings a real upload can never produce would silently never schedule a
// render for anything — exactly the bug this comment now documents against.
//
// The finer classification happens one layer down, inside the renderer
// itself: internal/preview/xlsx.go calls InspectDocumentContainer to learn
// which OOXML/ODF subtype a zip-shaped upload actually is, and refuses
// anything that is not XLSX (DOCX/PPTX/ODT/ODP/ODS included) with
// ErrUnsupported — the same terminal, non-retried outcome as today, just
// decided after one cheap render attempt instead of never being attempted.
// A plain-text file that is not delimited data similarly renders as a
// (possibly single-column) table rather than being pre-filtered — see
// internal/preview/csv.go's own comment on that trade-off.
//
// application/rtf is the exception: the coarse sniff reads RTF as text/plain, and
// it only gets here from the format policy, which names the type after
// inspecting the document (issue #1209).
var previewableMIMEs = map[string]struct{}{
	"image/jpeg":      {},
	"image/png":       {},
	"image/gif":       {},
	"application/pdf": {},
	"text/plain":      {},
	"application/zip": {},
	"application/rtf": {},
}

// NormalizeDetectedMIME reduces a stored detected type to the bare type for
// comparison: lowercase, no parameters, no surrounding space. It never repairs
// a value — an unparseable one degrades to DefaultContentType, which is not on
// the allowlist.
func NormalizeDetectedMIME(detected string) string {
	parsed, _, err := mime.ParseMediaType(detected)
	if err != nil {
		// ParseMediaType rejects a bare type with a stray parameter; the type
		// itself is still usable, so it is taken and the rest discarded.
		parsed = strings.TrimSpace(strings.ToLower(strings.SplitN(detected, ";", 2)[0]))
	}
	if parsed == "" {
		return DefaultContentType
	}
	return parsed
}

// PreviewSupported reports whether a detected type has a renderer at all.
//
// The type is the one *detected from the content* at upload, never the one the
// client declared and never an extension: a .png that is really a zip is
// already recorded as application/zip and is refused here.
func PreviewSupported(detectedMIME string) bool {
	_, ok := previewableMIMEs[filepolicy.PreviewMIME(NormalizeDetectedMIME(detectedMIME))]
	return ok
}

// InitialPreviewStatus is the state a finished upload lands in. It is decided
// once, at finalisation, from facts the server already has, so an attachment
// that can never have a preview never enters the worker's queue.
func InitialPreviewStatus(detectedMIME string, size int64) PreviewStatus {
	if !PreviewSupported(detectedMIME) || size <= 0 || size > MaxPreviewSourceBytes {
		return PreviewStatusUnsupported
	}
	return PreviewStatusPending
}

// InitialPolicyPreviewStatus uses catalog metadata for classified attachments;
// version zero retains the historical MIME-based renderer contract.
func InitialPolicyPreviewStatus(detectedMIME string, size int64, formatID filepolicy.FormatID, version int) PreviewStatus {
	rendererMIME := filepolicy.PolicyPreviewMIME(NormalizeDetectedMIME(detectedMIME), formatID, version)
	if rendererMIME == "" {
		return PreviewStatusUnsupported
	}
	return InitialPreviewStatus(rendererMIME, size)
}

// InitialDocumentPreviewStatus additionally admits a legacy PowerPoint only
// as a candidate. The worker still requires the CFB signature and converter
// validation before the bytes can cross the trust boundary.
func InitialDocumentPreviewStatus(detectedMIME, originalFilename string, size int64) PreviewStatus {
	if NormalizeDetectedMIME(detectedMIME) == "application/octet-stream" && strings.EqualFold(filepath.Ext(originalFilename), ".ppt") {
		if size > 0 && size <= MaxPreviewSourceBytes {
			return PreviewStatusPending
		}
		return PreviewStatusUnsupported
	}
	return InitialPreviewStatus(detectedMIME, size)
}

// PreviewObjectKey derives the SeaweedFS key of a preview object.
//
// It is built from the preview's own random UUID, not from the attachment's:
// the preview is a separate object with its own data key, bound to this id, so
// neither object can be opened as, or substituted for, the other. Like the
// attachment key, it never reaches a client.
func PreviewObjectKey(previewObjectID uuid.UUID) string {
	return "nchat/previews/" + previewObjectID.String()
}
