package httpapi_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

func TestPreviewPipelineContractManifestGates(t *testing.T) {
	t.Run("unauthenticated returns 401 without storage access", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("jpeg-preview-bytes"))
		fixture.store.setStatus(domain.StatusClean)

		request := httptest.NewRequest(http.MethodGet, "/attachments/"+fixture.store.attachmentID()+"/document-preview", nil)
		response := httptest.NewRecorder()
		fixture.router.ServeHTTP(response, request)

		if response.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", response.Code)
		}
		if fixture.objects.openCount() != 0 {
			t.Fatalf("storage opens = %d, want 0", fixture.objects.openCount())
		}
	})

	t.Run("invisible attachment returns 404 without storage access", func(t *testing.T) {
		fixture := newGateFixture(t)
		fixture.publishPreview(t, []byte("jpeg-preview-bytes"))
		fixture.store.setStatus(domain.StatusClean)
		fixture.store.refuseVisibility(domain.ErrNotFound)

		response := fixture.get(t, "/document-preview", nil)
		if response.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", response.Code)
		}
		if got := errorCode(t, response); got != "not_found" {
			t.Fatalf("error code = %q, want not_found", got)
		}
		if fixture.objects.openCount() != 0 {
			t.Fatalf("storage opens = %d, want 0", fixture.objects.openCount())
		}
	})

	for _, previewStatus := range []domain.PreviewStatus{
		domain.PreviewStatusPending,
		domain.PreviewStatusUnsupported,
		domain.PreviewStatusFailed,
	} {
		t.Run("clean without ready preview returns 409 for "+string(previewStatus), func(t *testing.T) {
			fixture := newGateFixture(t)
			fixture.store.setStatus(domain.StatusClean)
			fixture.store.mu.Lock()
			fixture.store.preview.PreviewStatus = previewStatus
			fixture.store.mu.Unlock()

			response := fixture.get(t, "/document-preview", nil)
			if response.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409", response.Code)
			}
			if got := errorCode(t, response); got != "preview_not_available" {
				t.Fatalf("error code = %q, want preview_not_available", got)
			}
			if fixture.objects.openCount() != 0 {
				t.Fatalf("storage opens = %d, want 0", fixture.objects.openCount())
			}
		})
	}
}

func TestPreviewPipelineContractPageHeadersAndBounds(t *testing.T) {
	fixture := newGateFixture(t)
	fixture.publishPreview(t, []byte("jpeg-page-1"))
	fixture.publishExtraPage(t, 2, []byte("jpeg-page-2"))
	fixture.store.setStatus(domain.StatusClean)

	for _, route := range []string{"/preview", "/document-preview/pages/1", "/document-preview/pages/2"} {
		response := fixture.get(t, route, nil)
		if response.Code != http.StatusOK {
			t.Fatalf("%s status = %d, want 200", route, response.Code)
		}
		assertInlinePreviewSecurityHeaders(t, route, domain.PreviewContentTypeJPEG, response)
	}

	for _, outOfBounds := range []string{
		"/document-preview/pages/0",
		"/document-preview/pages/-1",
		"/document-preview/pages/abc",
		"/document-preview/pages/3",
	} {
		response := fixture.get(t, outOfBounds, nil)
		if response.Code != http.StatusNotFound {
			t.Fatalf("%s status = %d, want 404", outOfBounds, response.Code)
		}
		if fixture.objects.openCount() != 0 {
			t.Fatalf("%s opened storage %d times, want 0", outOfBounds, fixture.objects.openCount())
		}
	}
}

func TestPreviewPipelineContractOriginalVsDerivedHeaders(t *testing.T) {
	fixture := newGateFixture(t)
	fixture.store.setStatus(domain.StatusClean)

	contentResp := fixture.get(t, "/content", nil)
	if contentResp.Code != http.StatusOK {
		t.Fatalf("/content status = %d, want 200", contentResp.Code)
	}
	if got := contentResp.Header().Get("Content-Disposition"); !strings.HasPrefix(got, "attachment;") || !strings.Contains(got, "report.txt") {
		t.Fatalf("/content Content-Disposition = %q, want attachment with filename", got)
	}
	if got := contentResp.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("/content Accept-Ranges = %q, want bytes", got)
	}
	if got := contentResp.Header().Get("Cache-Control"); got != "private, no-store, no-transform" {
		t.Fatalf("/content Cache-Control = %q, want private, no-store, no-transform", got)
	}

	multiRangeResp := fixture.get(t, "/content", map[string]string{"Range": "bytes=0-3,8-11"})
	if multiRangeResp.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("multi-range status = %d, want 416", multiRangeResp.Code)
	}
	if got := errorCode(t, multiRangeResp); got != "range_not_supported" {
		t.Fatalf("multi-range error code = %q, want range_not_supported", got)
	}
	wantRange := fmt.Sprintf("bytes */%d", len(gatePayload))
	if got := multiRangeResp.Header().Get("Content-Range"); got != wantRange {
		t.Fatalf("multi-range Content-Range = %q, want %q", got, wantRange)
	}
}

func assertInlinePreviewSecurityHeaders(t *testing.T, route, contentType string, response *httptest.ResponseRecorder) {
	t.Helper()
	if got := response.Header().Get("Content-Type"); got != contentType {
		t.Fatalf("%s Content-Type = %q, want %q", route, got, contentType)
	}
	if got := response.Header().Get("Content-Disposition"); got != "inline" {
		t.Fatalf("%s Content-Disposition = %q, want inline", route, got)
	}
	if got := response.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("%s X-Content-Type-Options = %q, want nosniff", route, got)
	}
	if got := response.Header().Get("Accept-Ranges"); got != "none" {
		t.Fatalf("%s Accept-Ranges = %q, want none", route, got)
	}
	if got := response.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("%s Cache-Control = %q, want private, no-store", route, got)
	}
}
