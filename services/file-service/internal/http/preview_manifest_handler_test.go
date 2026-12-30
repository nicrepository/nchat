package httpapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
)

func decodePreviewManifestEnvelope(t *testing.T, body []byte) domain.PreviewManifest {
	t.Helper()
	var envelope struct {
		Data domain.PreviewManifest `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatalf("decode manifest envelope: %v (%s)", err, string(body))
	}
	return envelope.Data
}

func TestPreviewManifestAuthorizationAndScanGates(t *testing.T) {
	t.Run("missing auth returns 401 without touching storage", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("jpeg-preview"))
		fixture.store.setStatus(domain.StatusClean)

		request := httptest.NewRequest(http.MethodGet, "/attachments/"+fixture.store.attachmentID()+"/preview-manifest", nil)
		response := httptest.NewRecorder()
		fixture.router.ServeHTTP(response, request)

		if response.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", response.Code)
		}
		if fixture.objects.openCount() != 0 {
			t.Fatalf("storage opens = %d, want 0", fixture.objects.openCount())
		}
	})

	t.Run("denies BOLA/IDOR and malformed IDs with non-enumerating 404", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("jpeg-preview"))
		fixture.store.setStatus(domain.StatusClean)
		fixture.store.refuseVisibility(domain.ErrNotFound)

		resp := fixture.get(t, "/preview-manifest", nil)
		if resp.Code != http.StatusNotFound || errorCode(t, resp) != "not_found" {
			t.Fatalf("BOLA response = %d %s, want 404 not_found", resp.Code, resp.Body.String())
		}
		if fixture.objects.openCount() != 0 {
			t.Fatalf("storage opens = %d, want 0", fixture.objects.openCount())
		}

		fixture.store.refuseVisibility(nil)
		badIDReq := httptest.NewRequest(http.MethodGet, "/attachments/not-a-uuid/preview-manifest", nil)
		badIDReq.Header.Set("Authorization", "Bearer "+testToken)
		badIDResp := httptest.NewRecorder()
		fixture.router.ServeHTTP(badIDResp, badIDReq)
		if badIDResp.Code != http.StatusNotFound || errorCode(t, badIDResp) != "not_found" {
			t.Fatalf("malformed UUID response = %d %s, want 404 not_found", badIDResp.Code, badIDResp.Body.String())
		}
	})

	for _, status := range []domain.Status{
		domain.StatusPendingUpload, domain.StatusPendingScan,
		domain.StatusRejected, domain.StatusFailed, domain.StatusDeleted,
	} {
		t.Run("refuses unapproved attachment status "+string(status)+" with 403", func(t *testing.T) {
			fixture := newGateFixture(t)
			fixture.publishPreview(t, []byte("jpeg-preview"))
			fixture.store.setStatus(status)

			assertRefusedWithoutContent(t, fixture.get(t, "/preview-manifest", nil), fixture.objects)
		})
	}
}

func TestPreviewManifestReturnsUnifiedSchemaByKindAndRetention(t *testing.T) {
	t.Run("document multipage manifest with active retention", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("page-1"))
		fixture.publishExtraPage(t, 2, []byte("page-2"))
		fixture.publishExtraPage(t, 3, []byte("page-3"))
		fixture.store.setStatus(domain.StatusClean)
		configurePreviewMeta(fixture.store, "relatorio.pdf", "application/pdf", filepolicy.IDPDF,
			domain.PreviewLifecycleAvailable, time.Now().Add(24*time.Hour))

		resp := fixture.get(t, "/preview-manifest", nil)
		assertManifestSecurityHeaders(t, resp)
		manifest := decodePreviewManifestEnvelope(t, resp.Body.Bytes())
		if err := manifest.Validate(); err != nil {
			t.Fatalf("manifest.Validate() failed: %v", err)
		}
		if manifest.PreviewKind != domain.PreviewKindDocument || manifest.PageCount != 3 || len(manifest.Pages) != 3 {
			t.Fatalf("unexpected document manifest: %+v", manifest)
		}
		if manifest.PreviewStatus != domain.PreviewLifecycleAvailable {
			t.Fatalf("status = %q, want available", manifest.PreviewStatus)
		}
	})

	t.Run("image manifest publishes variants", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("png-thumb"))
		fixture.store.setStatus(domain.StatusClean)
		configurePreviewMeta(fixture.store, "foto.png", "image/png", filepolicy.IDPNG,
			domain.PreviewLifecycleAvailable, time.Now().Add(24*time.Hour))

		resp := fixture.get(t, "/preview-manifest", nil)
		assertManifestSecurityHeaders(t, resp)
		manifest := decodePreviewManifestEnvelope(t, resp.Body.Bytes())
		if manifest.PreviewKind != domain.PreviewKindImage || len(manifest.Variants) != 3 {
			t.Fatalf("unexpected image manifest: %+v", manifest)
		}
	})

	t.Run("spreadsheet manifest publishes sheets", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishSheetPreview(t, []byte(`{"columns":["A"],"rows":[["1"]]}`))
		fixture.publishSlot(t, 2, []byte(`{"columns":["A"],"rows":[["2"]]}`), domain.PreviewContentTypeSheet)
		fixture.store.setStatus(domain.StatusClean)
		configurePreviewMeta(fixture.store, "dados.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filepolicy.IDXLSX,
			domain.PreviewLifecycleAvailable, time.Now().Add(24*time.Hour))

		resp := fixture.get(t, "/preview-manifest", nil)
		assertManifestSecurityHeaders(t, resp)
		manifest := decodePreviewManifestEnvelope(t, resp.Body.Bytes())
		if manifest.PreviewKind != domain.PreviewKindSpreadsheet || len(manifest.Sheets) != 2 || manifest.Sheets[1].Name != "Planilha 2" {
			t.Fatalf("unexpected spreadsheet manifest: %+v", manifest)
		}
	})

	t.Run("expired preview retention withholds pages and marks expired", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("page-1"))
		fixture.publishExtraPage(t, 2, []byte("page-2"))
		fixture.store.setStatus(domain.StatusClean)
		configurePreviewMeta(fixture.store, "antigo.pdf", "application/pdf", filepolicy.IDPDF,
			domain.PreviewLifecycleAvailable, time.Now().Add(-time.Minute))

		resp := fixture.get(t, "/preview-manifest", nil)
		assertManifestSecurityHeaders(t, resp)
		manifest := decodePreviewManifestEnvelope(t, resp.Body.Bytes())
		if manifest.PreviewStatus != domain.PreviewLifecycleExpired {
			t.Fatalf("status = %q, want expired", manifest.PreviewStatus)
		}
		if manifest.PageCount != 0 || len(manifest.Pages) != 0 {
			t.Fatalf("expired manifest must omit pages: %+v", manifest)
		}
	})

	t.Run("non-previewable attachment returns none and blocked without URLs", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.store.setStatus(domain.StatusClean)
		fixture.store.mu.Lock()
		fixture.store.preview.PreviewStatus = domain.PreviewStatusUnsupported
		fixture.store.preview.PreviewLifecycleStatus = domain.PreviewLifecycleBlocked
		fixture.store.preview.Filename = "modelo.dwg"
		fixture.store.preview.DetectedMIME = "application/octet-stream"
		fixture.store.preview.PolicyVersion = filepolicy.Version
		fixture.store.preview.FormatID = string(filepolicy.IDUnknown)
		fixture.store.mu.Unlock()

		resp := fixture.get(t, "/preview-manifest", nil)
		assertManifestSecurityHeaders(t, resp)
		manifest := decodePreviewManifestEnvelope(t, resp.Body.Bytes())
		if manifest.PreviewKind != domain.PreviewKindNone || manifest.PreviewStatus != domain.PreviewLifecycleBlocked {
			t.Fatalf("unexpected fallback manifest: %+v", manifest)
		}
	})
}

func TestPreviewManifestFeatureFlagAndMethodGuards(t *testing.T) {
	cfg := enabledConfig()
	cfg.UploadsEnabled = false
	router := newTestRouter(t, readyUseCases(), cfg)
	req := httptest.NewRequest(http.MethodGet, "/attachments/"+uuid.NewString()+"/preview-manifest", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp := httptest.NewRecorder()
	router.ServeHTTP(resp, req)
	if resp.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled uploads status = %d, want 503", resp.Code)
	}

	fixture := newGateFixture(t)
	postReq := httptest.NewRequest(http.MethodPost, "/attachments/"+fixture.store.attachmentID()+"/preview-manifest", nil)
	postReq.Header.Set("Authorization", "Bearer "+testToken)
	postResp := httptest.NewRecorder()
	fixture.router.ServeHTTP(postResp, postReq)
	if postResp.Code == http.StatusOK {
		t.Fatal("POST must not be accepted on /preview-manifest")
	}
}

func configurePreviewMeta(
	store *gateStore,
	filename, mime string,
	formatID filepolicy.FormatID,
	lifecycle domain.PreviewLifecycleStatus,
	expiresAt time.Time,
) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.preview.Filename = filename
	store.preview.DetectedMIME = mime
	store.preview.FormatID = string(formatID)
	store.preview.PolicyVersion = filepolicy.Version
	store.preview.PreviewLifecycleStatus = lifecycle
	store.preview.PreviewExpiresAt = expiresAt
}

func assertManifestSecurityHeaders(t *testing.T, resp *httptest.ResponseRecorder) {
	t.Helper()
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	if got := resp.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	if got := resp.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	body := resp.Body.String()
	for _, forbidden := range []string{`"url"`, `"signed_url"`, `"public_url"`, `"storage_object_key"`, `"wrapped_dek"`} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("manifest response leaked forbidden key %s: %s", forbidden, body)
		}
	}
}
