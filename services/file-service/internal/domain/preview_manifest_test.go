package domain_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

func TestPreviewKindAndVariantSetsAreClosed(t *testing.T) {
	for _, kind := range []domain.PreviewKind{
		domain.PreviewKindImage, domain.PreviewKindDocument,
		domain.PreviewKindSpreadsheet, domain.PreviewKindText, domain.PreviewKindNone,
	} {
		if !kind.Valid() {
			t.Fatalf("%q must be a valid PreviewKind", kind)
		}
	}
	for _, invalid := range []domain.PreviewKind{"", "IMAGE", "video", "audio"} {
		if invalid.Valid() {
			t.Fatalf("%q must not be a valid PreviewKind", invalid)
		}
	}

	for _, variant := range []domain.PreviewVariant{
		domain.PreviewVariantThumbnail, domain.PreviewVariantTimeline, domain.PreviewVariantViewer,
	} {
		if !variant.Valid() {
			t.Fatalf("%q must be a valid PreviewVariant", variant)
		}
	}
	for _, invalid := range []domain.PreviewVariant{"", "original", "URL"} {
		if invalid.Valid() {
			t.Fatalf("%q must not be a valid PreviewVariant", invalid)
		}
	}
}

func TestPreviewManifestContractValidPayloads(t *testing.T) {
	id := uuid.NewString()
	manifests := []struct {
		name     string
		manifest domain.PreviewManifest
	}{
		{
			name: "document with pages and dimensions",
			manifest: domain.PreviewManifest{
				SchemaVersion: domain.PreviewManifestSchemaVersion,
				AttachmentID:  id,
				PreviewStatus: domain.PreviewLifecycleAvailable,
				PreviewKind:   domain.PreviewKindDocument,
				MIMEType:      "application/pdf",
				FileName:      "relatorio.pdf",
				Size:          4829130,
				PageCount:     2,
				Pages: []domain.PreviewManifestPage{
					{Number: 1, Width: 1240, Height: 1754},
					{Number: 2, Width: 1240, Height: 1754},
				},
			},
		},
		{
			name: "image with dimensions and variants",
			manifest: domain.PreviewManifest{
				SchemaVersion: domain.PreviewManifestSchemaVersion,
				AttachmentID:  id,
				PreviewStatus: domain.PreviewLifecycleAvailable,
				PreviewKind:   domain.PreviewKindImage,
				MIMEType:      "image/png",
				FileName:      "diagrama.png",
				Size:          204800,
				Width:         1920,
				Height:        1080,
				Variants:      []domain.PreviewVariant{domain.PreviewVariantThumbnail, domain.PreviewVariantTimeline, domain.PreviewVariantViewer},
			},
		},
		{
			name: "spreadsheet with sheets",
			manifest: domain.PreviewManifest{
				SchemaVersion: domain.PreviewManifestSchemaVersion,
				AttachmentID:  id,
				PreviewStatus: domain.PreviewLifecycleAvailable,
				PreviewKind:   domain.PreviewKindSpreadsheet,
				MIMEType:      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				FileName:      "balanco.xlsx",
				Size:          81920,
				Sheets: []domain.PreviewManifestSheet{
					{ID: "sheet-1", Name: "Janeiro"},
					{ID: "sheet-2", Name: "Resumo"},
				},
			},
		},
		{
			name: "text safe preview",
			manifest: domain.PreviewManifest{
				SchemaVersion: domain.PreviewManifestSchemaVersion,
				AttachmentID:  id,
				PreviewStatus: domain.PreviewLifecycleAvailable,
				PreviewKind:   domain.PreviewKindText,
				MIMEType:      "text/plain",
				FileName:      "app.log",
				Size:          1024,
			},
		},
		{
			name: "none fallback without preview",
			manifest: domain.PreviewManifest{
				SchemaVersion: domain.PreviewManifestSchemaVersion,
				AttachmentID:  id,
				PreviewStatus: domain.PreviewLifecycleBlocked,
				PreviewKind:   domain.PreviewKindNone,
				MIMEType:      "application/octet-stream",
				FileName:      "arquivo.dwg",
				Size:          0,
			},
		},
	}

	forbiddenKeys := []string{
		`"url"`, `"signed_url"`, `"public_url"`, `"storage_object_key"`, `"wrapped_dek"`, `"kek_key_id"`, `"fid"`,
	}

	for _, tc := range manifests {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.manifest.Validate(); err != nil {
				t.Fatalf("Validate() unexpected error: %v", err)
			}
			encoded, err := json.Marshal(tc.manifest)
			if err != nil {
				t.Fatalf("Marshal() error: %v", err)
			}
			jsonText := string(encoded)
			for _, key := range forbiddenKeys {
				if strings.Contains(jsonText, key) {
					t.Fatalf("manifest JSON leaked forbidden key %s: %s", key, jsonText)
				}
			}
			var decoded domain.PreviewManifest
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				t.Fatalf("Unmarshal() error: %v", err)
			}
			if err := decoded.Validate(); err != nil {
				t.Fatalf("round-trip Validate() error: %v", err)
			}
		})
	}
}

func TestPreviewManifestContractRejectsInvalidPayloads(t *testing.T) {
	base := func() domain.PreviewManifest {
		return domain.PreviewManifest{
			SchemaVersion: domain.PreviewManifestSchemaVersion,
			AttachmentID:  uuid.NewString(),
			PreviewStatus: domain.PreviewLifecycleAvailable,
			PreviewKind:   domain.PreviewKindDocument,
			MIMEType:      "application/pdf",
			FileName:      "doc.pdf",
			Size:          1024,
			PageCount:     2,
			Pages:         []domain.PreviewManifestPage{{Number: 1, Width: 800, Height: 600}},
		}
	}

	cases := []struct {
		name   string
		mutate func(*domain.PreviewManifest)
	}{
		{name: "schema version zero", mutate: func(m *domain.PreviewManifest) { m.SchemaVersion = 0 }},
		{name: "schema version unsupported", mutate: func(m *domain.PreviewManifest) { m.SchemaVersion = 2 }},
		{name: "invalid attachment id", mutate: func(m *domain.PreviewManifest) { m.AttachmentID = "not-a-uuid" }},
		{name: "invalid status", mutate: func(m *domain.PreviewManifest) { m.PreviewStatus = "ready" }},
		{name: "invalid kind", mutate: func(m *domain.PreviewManifest) { m.PreviewKind = "video" }},
		{name: "empty mime type", mutate: func(m *domain.PreviewManifest) { m.MIMEType = "  " }},
		{name: "oversized mime type", mutate: func(m *domain.PreviewManifest) { m.MIMEType = strings.Repeat("a", 256) }},
		{name: "empty filename allowed", mutate: func(m *domain.PreviewManifest) { m.FileName = ""; m.MIMEType = "" }},
		{name: "control char in filename", mutate: func(m *domain.PreviewManifest) { m.FileName = "doc\n.pdf" }},
		{name: "negative size", mutate: func(m *domain.PreviewManifest) { m.Size = -1 }},
		{name: "negative page count", mutate: func(m *domain.PreviewManifest) { m.PageCount = -1 }},
		{name: "pages exceed page count", mutate: func(m *domain.PreviewManifest) {
			m.PageCount = 1
			m.Pages = []domain.PreviewManifestPage{{Number: 1}, {Number: 2}}
		}},
		{name: "non-increasing page numbers", mutate: func(m *domain.PreviewManifest) {
			m.Pages = []domain.PreviewManifestPage{{Number: 2}, {Number: 1}}
		}},
		{name: "zero page number", mutate: func(m *domain.PreviewManifest) {
			m.Pages = []domain.PreviewManifestPage{{Number: 0}}
		}},
		{name: "partial page dimensions", mutate: func(m *domain.PreviewManifest) {
			m.Pages = []domain.PreviewManifestPage{{Number: 1, Width: 800, Height: 0}}
		}},
		{name: "document with image dimensions", mutate: func(m *domain.PreviewManifest) { m.Width = 100; m.Height = 100 }},
		{name: "image with partial dimensions", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindImage
			m.PageCount = 0
			m.Pages = nil
			m.Width = 1920
			m.Height = 0
		}},
		{name: "image with duplicate variant", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindImage
			m.PageCount = 0
			m.Pages = nil
			m.Variants = []domain.PreviewVariant{domain.PreviewVariantViewer, domain.PreviewVariantViewer}
		}},
		{name: "image with unknown variant", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindImage
			m.PageCount = 0
			m.Pages = nil
			m.Variants = []domain.PreviewVariant{"public"}
		}},
		{name: "spreadsheet with url scheme in sheet id", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindSpreadsheet
			m.PageCount = 0
			m.Pages = nil
			m.Sheets = []domain.PreviewManifestSheet{{ID: "https://evil.example/sheet", Name: "Sheet1"}}
		}},
		{name: "spreadsheet with duplicate sheet id", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindSpreadsheet
			m.PageCount = 0
			m.Pages = nil
			m.Sheets = []domain.PreviewManifestSheet{{ID: "s1", Name: "A"}, {ID: "s1", Name: "B"}}
		}},
		{name: "none with pages", mutate: func(m *domain.PreviewManifest) { m.PreviewKind = domain.PreviewKindNone }},
		{name: "text with page count", mutate: func(m *domain.PreviewManifest) {
			m.PreviewKind = domain.PreviewKindText
			m.Pages = nil
			m.PageCount = 1
		}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			manifest := base()
			tc.mutate(&manifest)
			err := manifest.Validate()
			if !errors.Is(err, domain.ErrInvalidInput) {
				t.Fatalf("Validate() error = %v, want ErrInvalidInput", err)
			}
		})
	}
}
