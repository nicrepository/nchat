package domain_test

import (
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

func TestPreviewCapabilitySetIsClosed(t *testing.T) {
	for _, valid := range []domain.PreviewCapability{
		domain.PreviewCapabilityFull,
		domain.PreviewCapabilityMetadata,
		domain.PreviewCapabilityNone,
	} {
		if !valid.Valid() {
			t.Fatalf("%q must be a valid PreviewCapability", valid)
		}
	}
	for _, invalid := range []domain.PreviewCapability{"", "full_preview", "PARTIAL", "READY"} {
		if invalid.Valid() {
			t.Fatalf("%q must not be a valid PreviewCapability", invalid)
		}
	}
}

func TestClassifyPreviewCapabilityPolicyV1(t *testing.T) {
	cases := []struct {
		name string
		in   domain.PreviewCapabilityInput
		want domain.PreviewCapability
	}{
		// Positive FULL_PREVIEW cases (formats with dedicated renderer within budget)
		{name: "pdf within limit", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: 1}, want: domain.PreviewCapabilityFull},
		{name: "csv with charset", in: domain.PreviewCapabilityInput{DetectedMIME: "text/csv; charset=utf-8", FormatID: filepolicy.IDCSV, PolicyVersion: filepolicy.Version, Size: 1024}, want: domain.PreviewCapabilityFull},
		{name: "png uppercase", in: domain.PreviewCapabilityInput{DetectedMIME: "IMAGE/PNG", FormatID: filepolicy.IDPNG, PolicyVersion: filepolicy.Version, Size: domain.MaxPreviewSourceBytes}, want: domain.PreviewCapabilityFull},
		{name: "jpeg", in: domain.PreviewCapabilityInput{DetectedMIME: "image/jpeg", FormatID: filepolicy.IDJPEG, PolicyVersion: filepolicy.Version, Size: 2048}, want: domain.PreviewCapabilityFull},
		{name: "gif", in: domain.PreviewCapabilityInput{DetectedMIME: "image/gif", FormatID: filepolicy.IDGIF, PolicyVersion: filepolicy.Version, Size: 2048}, want: domain.PreviewCapabilityFull},
		{name: "docx", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", FormatID: filepolicy.IDDOCX, PolicyVersion: filepolicy.Version, Size: 4096}, want: domain.PreviewCapabilityFull},
		{name: "xlsx", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", FormatID: filepolicy.IDXLSX, PolicyVersion: filepolicy.Version, Size: 4096}, want: domain.PreviewCapabilityFull},
		{name: "pptx", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.openxmlformats-officedocument.presentationml.presentation", FormatID: filepolicy.IDPPTX, PolicyVersion: filepolicy.Version, Size: 4096}, want: domain.PreviewCapabilityFull},
		{name: "rtf", in: domain.PreviewCapabilityInput{DetectedMIME: "application/rtf", FormatID: filepolicy.IDRTF, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityFull},
		{name: "odt", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.oasis.opendocument.text", FormatID: filepolicy.IDODT, PolicyVersion: filepolicy.Version, Size: 4096}, want: domain.PreviewCapabilityFull},
		{name: "ods", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.oasis.opendocument.spreadsheet", FormatID: filepolicy.IDODS, PolicyVersion: filepolicy.Version, Size: 4096}, want: domain.PreviewCapabilityFull},

		// Boundary: previewable formats above MaxPreviewSourceBytes degrade to METADATA_PREVIEW
		{name: "pdf over preview budget", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: domain.MaxPreviewSourceBytes + 1}, want: domain.PreviewCapabilityMetadata},
		{name: "png over preview budget", in: domain.PreviewCapabilityInput{DetectedMIME: "image/png", FormatID: filepolicy.IDPNG, PolicyVersion: filepolicy.Version, Size: domain.MaxPreviewSourceBytes + 1}, want: domain.PreviewCapabilityMetadata},
		{name: "docx over preview budget", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", FormatID: filepolicy.IDDOCX, PolicyVersion: filepolicy.Version, Size: domain.MaxPreviewSourceBytes + 1}, want: domain.PreviewCapabilityMetadata},

		// Recognized allowed formats without dedicated renderer -> METADATA_PREVIEW
		{name: "txt", in: domain.PreviewCapabilityInput{DetectedMIME: "text/plain", FormatID: filepolicy.IDTXT, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "md", in: domain.PreviewCapabilityInput{DetectedMIME: "text/markdown", FormatID: filepolicy.IDMD, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "tsv", in: domain.PreviewCapabilityInput{DetectedMIME: "text/tab-separated-values", FormatID: filepolicy.IDTSV, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "json", in: domain.PreviewCapabilityInput{DetectedMIME: "application/json", FormatID: filepolicy.IDJSON, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "xml", in: domain.PreviewCapabilityInput{DetectedMIME: "application/xml", FormatID: filepolicy.IDXML, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "odp", in: domain.PreviewCapabilityInput{DetectedMIME: "application/vnd.oasis.opendocument.presentation", FormatID: filepolicy.IDODP, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "zip", in: domain.PreviewCapabilityInput{DetectedMIME: "application/zip", FormatID: filepolicy.IDZIP, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "webp", in: domain.PreviewCapabilityInput{DetectedMIME: "image/webp", FormatID: filepolicy.IDWEBP, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "eml", in: domain.PreviewCapabilityInput{DetectedMIME: "message/rfc822", FormatID: filepolicy.IDEML, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "mp3", in: domain.PreviewCapabilityInput{DetectedMIME: "audio/mpeg", FormatID: filepolicy.IDMP3, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "ogg", in: domain.PreviewCapabilityInput{DetectedMIME: "application/ogg", FormatID: filepolicy.IDOGG, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "wav", in: domain.PreviewCapabilityInput{DetectedMIME: "audio/wave", FormatID: filepolicy.IDWAV, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "mp4", in: domain.PreviewCapabilityInput{DetectedMIME: "video/mp4", FormatID: filepolicy.IDMP4, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "webm", in: domain.PreviewCapabilityInput{DetectedMIME: "video/webm", FormatID: filepolicy.IDWEBM, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "mov", in: domain.PreviewCapabilityInput{DetectedMIME: "video/quicktime", FormatID: filepolicy.IDMOV, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},
		{name: "avi", in: domain.PreviewCapabilityInput{DetectedMIME: "video/x-msvideo", FormatID: filepolicy.IDAVI, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityMetadata},

		// Negative and fail-closed cases -> NO_PREVIEW
		{name: "svg active", in: domain.PreviewCapabilityInput{DetectedMIME: "image/svg+xml", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "html active", in: domain.PreviewCapabilityInput{DetectedMIME: "text/html", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "javascript active", in: domain.PreviewCapabilityInput{DetectedMIME: "application/javascript", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "rtf without a classification", in: domain.PreviewCapabilityInput{DetectedMIME: "application/rtf", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "cad dwg", in: domain.PreviewCapabilityInput{DetectedMIME: "image/vnd.dwg", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "octet-stream", in: domain.PreviewCapabilityInput{DetectedMIME: "application/octet-stream", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "empty mime", in: domain.PreviewCapabilityInput{DetectedMIME: "", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "malformed mime", in: domain.PreviewCapabilityInput{DetectedMIME: ";;;", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "id mismatch docx as zip", in: domain.PreviewCapabilityInput{DetectedMIME: "application/zip", FormatID: filepolicy.IDDOCX, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "id mismatch pdf as html", in: domain.PreviewCapabilityInput{DetectedMIME: "text/html", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "unknown id with pdf mime", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDUnknown, PolicyVersion: filepolicy.Version, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "v1 pdf remains supported", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: 1, Size: 512}, want: domain.PreviewCapabilityFull},
		{name: "future policy version", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version + 1, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "negative policy version", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: -1, Size: 512}, want: domain.PreviewCapabilityNone},
		{name: "zero size", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: 0}, want: domain.PreviewCapabilityNone},
		{name: "negative size", in: domain.PreviewCapabilityInput{DetectedMIME: "application/pdf", FormatID: filepolicy.IDPDF, PolicyVersion: filepolicy.Version, Size: -5}, want: domain.PreviewCapabilityNone},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := domain.ClassifyPreviewCapability(tc.in); got != tc.want {
				t.Fatalf("ClassifyPreviewCapability(%+v) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestClassifyPreviewCapabilityLegacyV0(t *testing.T) {
	cases := []struct {
		name string
		mime string
		size int64
		want domain.PreviewCapability
	}{
		{name: "legacy pdf", mime: "application/pdf", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy png", mime: "image/png", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy jpeg", mime: "image/jpeg", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy gif", mime: "image/gif", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy text/plain", mime: "text/plain; charset=utf-8", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy zip", mime: "application/zip", size: 1024, want: domain.PreviewCapabilityFull},
		{name: "legacy pdf over budget", mime: "application/pdf", size: domain.MaxPreviewSourceBytes + 1, want: domain.PreviewCapabilityMetadata},
		{name: "legacy webp", mime: "image/webp", size: 1024, want: domain.PreviewCapabilityMetadata},
		{name: "legacy mp3", mime: "audio/mpeg", size: 1024, want: domain.PreviewCapabilityMetadata},
		{name: "legacy mp4", mime: "video/mp4", size: 1024, want: domain.PreviewCapabilityMetadata},
		{name: "legacy json", mime: "application/json", size: 1024, want: domain.PreviewCapabilityMetadata},
		{name: "legacy markdown", mime: "text/markdown", size: 1024, want: domain.PreviewCapabilityMetadata},
		{name: "legacy octet-stream never trusts extension", mime: "application/octet-stream", size: 1024, want: domain.PreviewCapabilityNone},
		{name: "legacy svg", mime: "image/svg+xml", size: 1024, want: domain.PreviewCapabilityNone},
		{name: "legacy html", mime: "text/html", size: 1024, want: domain.PreviewCapabilityNone},
		{name: "legacy exe", mime: "application/x-dosexec", size: 1024, want: domain.PreviewCapabilityNone},
		{name: "legacy empty", mime: "", size: 1024, want: domain.PreviewCapabilityNone},
		{name: "legacy zero size", mime: "application/pdf", size: 0, want: domain.PreviewCapabilityNone},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := domain.PreviewCapabilityInput{DetectedMIME: tc.mime, Size: tc.size}
			if got := domain.ClassifyPreviewCapability(in); got != tc.want {
				t.Fatalf("ClassifyPreviewCapability(%+v) = %q, want %q", in, got, tc.want)
			}
		})
	}
}
