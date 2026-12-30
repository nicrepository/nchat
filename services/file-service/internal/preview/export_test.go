package preview

import (
	"context"
	"encoding/json"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/references"
)

// ReadTextPages is the extraction without its time budget, for a test about
// what is read and not about how long it takes: the race detector alone makes a
// dense page spend the whole budget.
func ReadTextPages(ctx context.Context, data []byte, count int) (pages []json.RawMessage, err error) {
	err = withPDFDocument(ctx, data, func(instance pdfium.Pdfium, document references.FPDF_DOCUMENT) error {
		pages = readTextPages(ctx, instance, document, count)
		return nil
	})
	return pages, err
}
