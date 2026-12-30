// Package preview turns an attachment's plaintext into the small preview the
// client shows inline (RF-31): a raster for images and PDFs, a bounded JSON
// table for spreadsheets and CSV.
//
// Everything in this package is a pure transformation: bytes in, a preview
// out. It has no database, no storage, no authorization and no knowledge of
// who is asking — those belong to the caller, which has already decided that
// this content may be rendered. That separation is what keeps the risky part
// of the feature, the decoders, small and testable.
//
// # Threat posture
//
// Both decoders are fed attacker-controlled bytes by definition, so the limits
// below are the feature, not decoration:
//
//   - the source is read through a bounded reader, so no attachment larger than
//     domain.MaxPreviewSourceBytes is ever held in memory;
//   - an image's declared dimensions are checked from its header, before a
//     single pixel is allocated, so a decompression bomb is refused rather than
//     decoded;
//   - a PDF is parsed by PDFium compiled to WebAssembly and run under wazero,
//     in a memory-isolated sandbox with an explicit page limit and a context
//     that closes the module when it expires. Nothing is executed by the host;
//   - there is no subprocess, no shell, no temporary file and no path built
//     from anything the client supplied. A hostile filename cannot reach this
//     package at all: only bytes and a detected type do.
//
// Failures are classified for the caller: ErrUnsupported is an expected absence
// (no renderer, or beyond the limits), ErrRender is an operational failure of a
// file that claimed a supported type. Anything else is transient and worth a
// retry.
package preview

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	converterapi "github.com/nicrepository/nchat/services/file-service/internal/converter"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

// Error classes. They are the whole contract with the job: one means "this will
// never work, and that is fine", the other means "this should have worked".
var (
	// ErrUnsupported marks content this service will not render: a type with no
	// decoder, or a file outside the render limits. It is permanent and
	// expected, and the client shows an icon.
	ErrUnsupported = errors.New("preview unsupported")
	// ErrRender marks content that claimed a supported type and could not be
	// rendered: malformed, truncated, encrypted, or empty of pages. It is
	// permanent and operational.
	ErrRender = errors.New("preview render failed")
)

// Renderer produces previews. It holds no state: a PDF render builds and tears
// down its own sandbox, so a renderer that is never asked for a PDF costs
// nothing and a process that has finished one holds nothing.
type DocumentConverter interface {
	Convert(ctx context.Context, format converterapi.Format, source io.Reader) ([]byte, error)
}

type Renderer struct{ converter DocumentConverter }

// Document is everything one render produced.
type Document struct {
	// Pages is every rendered page, and ContentType the one type they all share.
	Pages       [][]byte
	ContentType string
	// TextLayer is the text of those pages (issue #1208). Nil for anything that
	// is not a document, and for a document whose text could not be read in time.
	TextLayer []byte
}

// New returns the renderer used by the preview job.
func New() *Renderer { return &Renderer{} }

func NewWithDocumentConverter(converter DocumentConverter) *Renderer {
	return &Renderer{converter: converter}
}

// Render reads src and returns every rendered page plus the one content type
// they all share. A raster renderer (image or PDF) returns one JPEG per page,
// each no larger than domain.MaxPreviewDimension on its longest edge — every
// non-PDF raster is exactly one page, a PDF up to domain.MaxPreviewPDFPages,
// bounded by the document's real page count. A spreadsheet renderer returns one
// page per tab, up to domain.MaxPreviewSheets, each a bounded JSON table; a CSV is
// one.
//
// detectedMIME is the type detected from the content at upload — never a
// declared type and never an extension. It selects the decoder; the decoder
// then validates the bytes itself, so a mismatch fails rather than being
// coerced.
func (r *Renderer) Render(
	ctx context.Context, detectedMIME string, src io.Reader,
) ([][]byte, string, error) {
	document, err := r.RenderDocument(ctx, detectedMIME, "", src)
	return document.Pages, document.ContentType, err
}

func (r *Renderer) RenderDocument(
	ctx context.Context, detectedMIME, originalFilename string, src io.Reader,
) (Document, error) {
	if !domain.PreviewSupported(detectedMIME) && !legacyPowerPoint(detectedMIME, originalFilename) {
		return Document{}, fmt.Errorf("%w: no renderer for this content type", ErrUnsupported)
	}
	data, err := readBounded(src, domain.MaxPreviewSourceBytes)
	if err != nil {
		return Document{}, err
	}
	if err := ctx.Err(); err != nil {
		return Document{}, err
	}
	switch filepolicy.PreviewMIME(domain.NormalizeDetectedMIME(detectedMIME)) {
	case "application/pdf":
		return renderPDFDocument(ctx, data)
	case "text/plain":
		// The only sniff net/http.DetectContentType ever produces for
		// delimited text — CSV included, and indistinguishable from any other
		// readable text at this layer. See previewableMIMEs' own comment.
		return sheetPages(renderCSV(data))
	case "application/zip":
		return r.renderPackage(ctx, data)
	case "application/rtf":
		return r.convertAndRasterize(ctx, converterapi.FormatRTF, data)
	case "application/octet-stream":
		return r.renderLegacyPowerPoint(ctx, data)
	default:
		image, err := renderImage(data)
		return rendered([][]byte{image}, domain.PreviewContentTypeJPEG, err)
	}
}

// legacyPowerPoint names the one candidate the extension may propose; its
// content is checked before it is converted.
func legacyPowerPoint(detectedMIME, filename string) bool {
	return domain.NormalizeDetectedMIME(detectedMIME) == "application/octet-stream" && strings.EqualFold(filepath.Ext(filename), ".ppt")
}

func (r *Renderer) renderLegacyPowerPoint(ctx context.Context, data []byte) (Document, error) {
	if !bytes.HasPrefix(data, []byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}) {
		return Document{}, fmt.Errorf("%w: legacy PPT candidate is not CFB", ErrUnsupported)
	}
	return r.convertAndRasterize(ctx, converterapi.FormatPPT, data)
}

func sheetPages(pages [][]byte, err error) (Document, error) {
	return rendered(pages, domain.PreviewContentTypeSheet, err)
}

func rendered(pages [][]byte, contentType string, err error) (Document, error) {
	if err != nil {
		return Document{}, err
	}
	return Document{Pages: pages, ContentType: contentType}, nil
}

// renderPackage renders an OOXML or OpenDocument package by what it contains.
func (r *Renderer) renderPackage(ctx context.Context, data []byte) (Document, error) {
	detected, err := inspectDocumentContainer(ctx, data)
	if err != nil {
		return Document{}, fmt.Errorf("%w: %w", ErrUnsupported, err)
	}
	switch detected {
	case xlsxSpreadsheetMIME:
		return sheetPages(renderXLSX(data))
	case odsSpreadsheetMIME:
		return sheetPages(renderODS(data))
	case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		return r.convertAndRasterize(ctx, converterapi.FormatDOCX, data)
	case "application/vnd.oasis.opendocument.text":
		return r.convertAndRasterize(ctx, converterapi.FormatODT, data)
	case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
		return r.convertAndRasterize(ctx, converterapi.FormatPPTX, data)
	default:
		return Document{}, fmt.Errorf("%w: no renderer for document container", ErrUnsupported)
	}
}

func (r *Renderer) convertAndRasterize(ctx context.Context, format converterapi.Format, data []byte) (Document, error) {
	if r.converter == nil {
		return Document{}, fmt.Errorf("%w: document converter unavailable", ErrUnsupported)
	}
	pdf, err := r.converter.Convert(ctx, format, bytes.NewReader(data))
	if err != nil {
		switch {
		case errors.Is(err, converterapi.ErrBlocked):
			return Document{}, fmt.Errorf("%w: converter blocked document", ErrUnsupported)
		case errors.Is(err, converterapi.ErrPermanent):
			return Document{}, fmt.Errorf("%w: converter rejected document", ErrRender)
		default:
			return Document{}, err
		}
	}
	return renderPDFDocument(ctx, pdf)
}

// renderPDFDocument rasterises a PDF and then reads its text. The pages are the
// preview; the text can only add to it.
func renderPDFDocument(ctx context.Context, pdf []byte) (Document, error) {
	pages, err := renderPDFPages(ctx, pdf)
	if err != nil {
		return Document{}, err
	}
	return Document{
		Pages:       pages,
		ContentType: domain.PreviewContentTypeJPEG,
		TextLayer:   extractPDFText(ctx, pdf, len(pages)),
	}, nil
}

// readBounded reads at most limit bytes and refuses anything longer.
//
// The check is "one byte past the limit", so an oversized source is detected
// without ever being buffered. An empty source is refused here rather than in a
// decoder, because zero bytes are not a malformed image — they are nothing.
func readBounded(src io.Reader, limit int64) ([]byte, error) {
	var buf bytes.Buffer
	n, err := io.Copy(&buf, io.LimitReader(src, limit+1))
	if err != nil {
		// A failed read of an already stored object is transient: storage or
		// the network, not the content.
		return nil, fmt.Errorf("read preview source: %w", err)
	}
	if n > limit {
		return nil, fmt.Errorf("%w: source exceeds the preview size limit", ErrUnsupported)
	}
	if n == 0 {
		return nil, fmt.Errorf("%w: empty source", ErrRender)
	}
	return buf.Bytes(), nil
}
