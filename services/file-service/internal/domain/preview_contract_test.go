package domain_test

import (
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

func TestPolicyV1PreviewEligibilityContract(t *testing.T) {
	cases := []struct {
		name     string
		mime     string
		formatID filepolicy.FormatID
		version  int
		size     int64
		want     domain.PreviewStatus
	}{
		// Supported v1 previewable formats
		{name: "v1 pdf", mime: "application/pdf", formatID: filepolicy.IDPDF, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 csv", mime: "text/csv", formatID: filepolicy.IDCSV, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", formatID: filepolicy.IDDOCX, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", formatID: filepolicy.IDXLSX, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", formatID: filepolicy.IDPPTX, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 odt", mime: "application/vnd.oasis.opendocument.text", formatID: filepolicy.IDODT, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 ods", mime: "application/vnd.oasis.opendocument.spreadsheet", formatID: filepolicy.IDODS, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 jpeg", mime: "image/jpeg", formatID: filepolicy.IDJPEG, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 png", mime: "image/png", formatID: filepolicy.IDPNG, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 gif", mime: "image/gif", formatID: filepolicy.IDGIF, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},

		// Allowed in v1 catalog without preview renderer (audit gaps / non-previewable)
		{name: "v1 txt unsupported", mime: "text/plain", formatID: filepolicy.IDTXT, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 md unsupported", mime: "text/markdown", formatID: filepolicy.IDMD, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 tsv unsupported", mime: "text/tab-separated-values", formatID: filepolicy.IDTSV, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 json unsupported", mime: "application/json", formatID: filepolicy.IDJSON, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 xml unsupported", mime: "application/xml", formatID: filepolicy.IDXML, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "rtf pages", mime: "application/rtf", formatID: filepolicy.IDRTF, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusPending},
		{name: "v1 odp unsupported", mime: "application/vnd.oasis.opendocument.presentation", formatID: filepolicy.IDODP, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 zip unsupported", mime: "application/zip", formatID: filepolicy.IDZIP, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 webp unsupported", mime: "image/webp", formatID: filepolicy.IDWEBP, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 eml unsupported", mime: "message/rfc822", formatID: filepolicy.IDEML, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 mp3 unsupported", mime: "audio/mpeg", formatID: filepolicy.IDMP3, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 mp4 unsupported", mime: "video/mp4", formatID: filepolicy.IDMP4, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},

		// Active/restricted/unknown formats and size boundaries
		{name: "v1 svg blocked", mime: "image/svg+xml", formatID: filepolicy.IDUnknown, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "v1 html blocked", mime: "text/html", formatID: filepolicy.IDUnknown, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "rtf without a classification", mime: "application/rtf", formatID: filepolicy.IDUnknown, version: filepolicy.Version, size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "size zero", mime: "application/pdf", formatID: filepolicy.IDPDF, version: filepolicy.Version, size: 0, want: domain.PreviewStatusUnsupported},
		{name: "size negative", mime: "application/pdf", formatID: filepolicy.IDPDF, version: filepolicy.Version, size: -1, want: domain.PreviewStatusUnsupported},
		{name: "size exact max", mime: "application/pdf", formatID: filepolicy.IDPDF, version: filepolicy.Version, size: domain.MaxPreviewSourceBytes, want: domain.PreviewStatusPending},
		{name: "size over max", mime: "application/pdf", formatID: filepolicy.IDPDF, version: filepolicy.Version, size: domain.MaxPreviewSourceBytes + 1, want: domain.PreviewStatusUnsupported},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := domain.InitialPolicyPreviewStatus(tc.mime, tc.size, tc.formatID, tc.version); got != tc.want {
				t.Fatalf("InitialPolicyPreviewStatus(%q, %d, %q, %d) = %q, want %q",
					tc.mime, tc.size, tc.formatID, tc.version, got, tc.want)
			}
		})
	}
}

func TestLegacyDocumentPreviewContract(t *testing.T) {
	cases := []struct {
		name     string
		mime     string
		filename string
		size     int64
		want     domain.PreviewStatus
	}{
		{name: "legacy ppt candidate", mime: "application/octet-stream", filename: "deck.ppt", size: 1024, want: domain.PreviewStatusPending},
		{name: "legacy PPT uppercase", mime: "application/octet-stream", filename: "deck.PPT", size: domain.MaxPreviewSourceBytes, want: domain.PreviewStatusPending},
		{name: "legacy ppt over max", mime: "application/octet-stream", filename: "deck.ppt", size: domain.MaxPreviewSourceBytes + 1, want: domain.PreviewStatusUnsupported},
		{name: "legacy ppt empty", mime: "application/octet-stream", filename: "deck.ppt", size: 0, want: domain.PreviewStatusUnsupported},
		{name: "legacy rtf rejected", mime: "application/octet-stream", filename: "doc.rtf", size: 1024, want: domain.PreviewStatusUnsupported},
		{name: "legacy svg rejected", mime: "image/svg+xml", filename: "vec.svg", size: 1024, want: domain.PreviewStatusUnsupported},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := domain.InitialDocumentPreviewStatus(tc.mime, tc.filename, tc.size); got != tc.want {
				t.Fatalf("InitialDocumentPreviewStatus(%q, %q, %d) = %q, want %q",
					tc.mime, tc.filename, tc.size, got, tc.want)
			}
		})
	}
}

func TestPreviewContentTypeSetIsClosed(t *testing.T) {
	for _, valid := range []string{domain.PreviewContentTypeJPEG, domain.PreviewContentTypeSheet} {
		if !domain.PreviewContentTypeValid(valid) {
			t.Fatalf("%q must be a valid preview content type", valid)
		}
	}
	for _, invalid := range []string{"", "application/json", "text/html", "image/svg+xml", "image/png"} {
		if domain.PreviewContentTypeValid(invalid) {
			t.Fatalf("%q must not be a valid preview content type", invalid)
		}
	}
}
