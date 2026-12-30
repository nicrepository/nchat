package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

type dimensionStoreStub struct {
	service.AttachmentStore
	record service.StoredAttachment
	pages  []domain.PreviewManifestPage
	err    error
	calls  int
}

func (s *dimensionStoreStub) GetAuthorized(context.Context, service.AttachmentAuthInput) (service.StoredAttachment, error) {
	return s.record, nil
}

func (s *dimensionStoreStub) ListPreviewPageDimensions(context.Context, string) ([]domain.PreviewManifestPage, error) {
	s.calls++
	if s.err != nil {
		return nil, s.err
	}
	return s.pages, nil
}

func newManifestService(t *testing.T, store service.AttachmentStore) *service.AttachmentService {
	t.Helper()
	return service.NewAttachmentService(
		&fakeAuthorizer{}, store, newFakeObjects(), testKeyring(t),
		domain.DefaultMaxUploadBytes, true, nil, discardLogger(),
	)
}

func manifestAuthInput(attachmentID string) service.AttachmentAuthInput {
	return service.AttachmentAuthInput{
		AttachmentID: attachmentID,
		UserID:       "33333333-3333-4333-8333-333333333333",
		SessionID:    "44444444-4444-4444-8444-444444444444",
	}
}

func baseManifestRecord() service.StoredAttachment {
	return service.StoredAttachment{
		ID:                     "11111111-1111-4111-8111-111111111111",
		WorkspaceID:            "22222222-2222-4222-8222-222222222222",
		Status:                 domain.StatusClean,
		DetectedMIME:           "application/pdf",
		FormatID:               "pdf",
		PolicyVersion:          1,
		Filename:               "report.pdf",
		Size:                   1024,
		SessionExpiresAt:       time.Now().Add(time.Hour),
		PreviewStatus:          domain.PreviewStatusReady,
		PreviewPageCount:       3,
		PreviewContentType:     domain.PreviewContentTypeJPEG,
		PreviewLifecycleStatus: domain.PreviewLifecycleAvailable,
		PreviewExpiresAt:       time.Now().Add(24 * time.Hour),
	}
}

func TestDocumentPreviewManifestIncludesValidDimensions(t *testing.T) {
	record := baseManifestRecord()
	record.PreviewWidth = 905
	record.PreviewHeight = 1280
	store := &dimensionStoreStub{
		record: record,
		pages: []domain.PreviewManifestPage{
			{Number: 2, Width: 1280, Height: 720},
			{Number: 3, Width: 905, Height: 1280},
			{Number: 4, Width: 905, Height: 1280}, // out of range: filtered out
			{Number: 3, Width: 0, Height: 100},    // non-positive: filtered out
		},
	}
	info, err := newManifestService(t, store).DocumentPreviewManifest(
		context.Background(), manifestAuthInput(record.ID),
	)
	if err != nil {
		t.Fatalf("DocumentPreviewManifest: %v", err)
	}
	if info.PageCount != 3 || len(info.Pages) != 3 {
		t.Fatalf("got pageCount=%d pages=%+v", info.PageCount, info.Pages)
	}
	if info.Pages[0] != (domain.PreviewManifestPage{Number: 1, Width: 905, Height: 1280}) {
		t.Fatalf("unexpected page 1: %+v", info.Pages[0])
	}
	if info.Pages[1] != (domain.PreviewManifestPage{Number: 2, Width: 1280, Height: 720}) {
		t.Fatalf("unexpected page 2: %+v", info.Pages[1])
	}
	if store.calls != 1 {
		t.Fatalf("ListPreviewPageDimensions calls = %d, want 1", store.calls)
	}
}

func TestDocumentPreviewManifestOmitsDimensionsForLegacyAndSheets(t *testing.T) {
	t.Run("legacy null dimensions", func(t *testing.T) {
		record := baseManifestRecord()
		record.PreviewPageCount = 2
		store := &dimensionStoreStub{record: record}
		info, err := newManifestService(t, store).DocumentPreviewManifest(
			context.Background(), manifestAuthInput(record.ID),
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(info.Pages) != 0 {
			t.Fatalf("expected omitted pages for legacy rows, got %+v", info.Pages)
		}
	})

	t.Run("sheets skip dimension query", func(t *testing.T) {
		record := baseManifestRecord()
		record.PreviewPageCount = 1
		record.PreviewContentType = domain.PreviewContentTypeSheet
		record.PreviewWidth = 1280
		record.PreviewHeight = 720
		store := &dimensionStoreStub{record: record}
		info, err := newManifestService(t, store).DocumentPreviewManifest(
			context.Background(), manifestAuthInput(record.ID),
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(info.Pages) != 0 || store.calls != 0 {
			t.Fatalf("sheets must omit pages and skip query: pages=%+v calls=%d", info.Pages, store.calls)
		}
	})

	t.Run("not ready returns ErrPreviewUnavailable", func(t *testing.T) {
		record := baseManifestRecord()
		record.PreviewStatus = domain.PreviewStatusPending
		store := &dimensionStoreStub{record: record}
		_, err := newManifestService(t, store).DocumentPreviewManifest(
			context.Background(), manifestAuthInput(record.ID),
		)
		if !errors.Is(err, domain.ErrPreviewUnavailable) {
			t.Fatalf("err = %v, want ErrPreviewUnavailable", err)
		}
	})

	t.Run("not clean returns ErrNotDownloadable", func(t *testing.T) {
		record := baseManifestRecord()
		record.Status = domain.StatusPendingScan
		store := &dimensionStoreStub{record: record}
		_, err := newManifestService(t, store).DocumentPreviewManifest(
			context.Background(), manifestAuthInput(record.ID),
		)
		if !errors.Is(err, domain.ErrNotDownloadable) {
			t.Fatalf("err = %v, want ErrNotDownloadable", err)
		}
	})
}

func TestPreviewManifestPopulatesDocumentAndImageDimensions(t *testing.T) {
	record := baseManifestRecord()
	record.PreviewPageCount = 2
	record.PreviewWidth = 905
	record.PreviewHeight = 1280
	store := &dimensionStoreStub{
		record: record,
		pages:  []domain.PreviewManifestPage{{Number: 2, Width: 1280, Height: 720}},
	}
	manifest, err := newManifestService(t, store).PreviewManifest(
		context.Background(), manifestAuthInput(record.ID),
	)
	if err != nil {
		t.Fatalf("PreviewManifest: %v", err)
	}
	if manifest.Pages[0].Width != 905 || manifest.Pages[0].Height != 1280 {
		t.Fatalf("page 1 dims = %+v", manifest.Pages[0])
	}
	if manifest.Pages[1].Width != 1280 || manifest.Pages[1].Height != 720 {
		t.Fatalf("page 2 dims = %+v", manifest.Pages[1])
	}

	store.record.DetectedMIME = "image/png"
	store.record.FormatID = "png"
	store.record.PreviewPageCount = 1
	imgManifest, err := newManifestService(t, store).PreviewManifest(
		context.Background(), manifestAuthInput(record.ID),
	)
	if err != nil {
		t.Fatalf("image PreviewManifest: %v", err)
	}
	if imgManifest.Width != 905 || imgManifest.Height != 1280 {
		t.Fatalf("image dims = %dx%d, want 905x1280", imgManifest.Width, imgManifest.Height)
	}
}

type textLayerStoreStub struct {
	dimensionStoreStub
	hasText bool
	textErr error
	asked   int
}

func (s *textLayerStoreStub) HasPreviewTextLayer(context.Context, string) (bool, error) {
	s.asked++
	return s.hasText, s.textErr
}

func TestDocumentPreviewManifestReportsTheTextLayer(t *testing.T) {
	boom := errors.New("text lookup failed")
	for name, test := range map[string]struct {
		contentType string
		hasText     bool
		storeErr    error
		want        bool
		wantAsked   int
	}{
		"document with text":    {domain.PreviewContentTypeJPEG, true, nil, true, 1},
		"document without text": {domain.PreviewContentTypeJPEG, false, nil, false, 1},
		"sheet is never asked":  {domain.PreviewContentTypeSheet, true, nil, false, 0},
		"store failure":         {domain.PreviewContentTypeJPEG, true, boom, false, 1},
	} {
		t.Run(name, func(t *testing.T) {
			record := baseManifestRecord()
			record.PreviewContentType = test.contentType
			store := &textLayerStoreStub{
				dimensionStoreStub: dimensionStoreStub{record: record},
				hasText:            test.hasText, textErr: test.storeErr,
			}
			info, err := newManifestService(t, store).DocumentPreviewManifest(
				context.Background(), manifestAuthInput(record.ID),
			)
			if !errors.Is(err, test.storeErr) {
				t.Fatalf("error = %v, want %v", err, test.storeErr)
			}
			if info.TextLayer != test.want || store.asked != test.wantAsked {
				t.Fatalf("textLayer = %v after %d lookups", info.TextLayer, store.asked)
			}
		})
	}
}
