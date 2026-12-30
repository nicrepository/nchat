package preview_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/preview"
)

func decodeSheet(t *testing.T, page []byte) map[string]any {
	t.Helper()
	var decoded map[string]any
	if err := json.Unmarshal(page, &decoded); err != nil {
		t.Fatalf("decode sheet preview: %v", err)
	}
	return decoded
}

func TestRenderCSVParsesCommaDelimitedFiles(t *testing.T) {
	pages, contentType, err := renderPagesWithType(t, "text/plain", []byte("a,b,c\n1,2,3\n4,5,6\n"))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if contentType != domain.PreviewContentTypeSheet {
		t.Fatalf("content type = %q, want %q", contentType, domain.PreviewContentTypeSheet)
	}
	if len(pages) != 1 {
		t.Fatalf("pages = %d, want 1", len(pages))
	}
	sheet := decodeSheet(t, pages[0])
	rows, _ := sheet["rows"].([]any)
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	columns, _ := sheet["columns"].([]any)
	if len(columns) != 3 || columns[0] != "A" || columns[1] != "B" || columns[2] != "C" {
		t.Fatalf("columns = %v, want [A B C]", columns)
	}
}

func TestRenderCSVSniffsSemicolonAndTabDelimiters(t *testing.T) {
	for name, source := range map[string]string{
		"semicolon": "a;b;c\n1;2;3\n",
		"tab":       "a\tb\tc\n1\t2\t3\n",
	} {
		t.Run(name, func(t *testing.T) {
			pages, _, err := renderPagesWithType(t, "text/plain", []byte(source))
			if err != nil {
				t.Fatalf("render: %v", err)
			}
			sheet := decodeSheet(t, pages[0])
			row0, _ := sheet["rows"].([]any)[0].([]any)
			if len(row0) != 3 {
				t.Fatalf("first row has %d cells, want 3: %v", len(row0), row0)
			}
		})
	}
}

func TestRenderCSVStripsAUTF8BOM(t *testing.T) {
	source := append([]byte{0xEF, 0xBB, 0xBF}, []byte("a,b\n1,2\n")...)
	pages, _, err := renderPagesWithType(t, "text/plain", source)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	columns, _ := sheet["columns"].([]any)
	if len(columns) != 2 {
		t.Fatalf("columns = %v, want 2 entries (BOM must not leak into the first cell)", columns)
	}
}

func TestRenderCSVRejectsUTF16(t *testing.T) {
	source := append([]byte{0xFF, 0xFE}, []byte("a\x00,\x00b\x00\n")...)
	_, _, err := renderPagesWithType(t, "text/plain", source)
	if !errors.Is(err, preview.ErrUnsupported) {
		t.Fatalf("error = %v, want ErrUnsupported", err)
	}
}

func TestRenderCSVRejectsInvalidUTF8(t *testing.T) {
	_, _, err := renderPagesWithType(t, "text/plain", []byte("a,b\n\xff\xfe,2\n"))
	if !errors.Is(err, preview.ErrUnsupported) {
		t.Fatalf("error = %v, want ErrUnsupported", err)
	}
}

func TestRenderCSVAcceptsRaggedRows(t *testing.T) {
	pages, _, err := renderPagesWithType(t, "text/plain", []byte("a,b,c\n1,2\n3,4,5,6\n"))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	rows, _ := sheet["rows"].([]any)
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3 (ragged rows must not fail the parse)", len(rows))
	}
}

func TestRenderCSVTruncatesExcessRows(t *testing.T) {
	var b strings.Builder
	for i := 0; i < domain.MaxPreviewSheetRows+50; i++ {
		b.WriteString("x,y\n")
	}
	pages, _, err := renderPagesWithType(t, "text/plain", []byte(b.String()))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	rows, _ := sheet["rows"].([]any)
	if len(rows) != domain.MaxPreviewSheetRows {
		t.Fatalf("rows = %d, want the cap of %d", len(rows), domain.MaxPreviewSheetRows)
	}
	if truncated, _ := sheet["truncatedRows"].(bool); !truncated {
		t.Fatal("truncatedRows must be true")
	}
}

func TestRenderCSVTruncatesExcessColumns(t *testing.T) {
	var row strings.Builder
	for i := 0; i < domain.MaxPreviewSheetColumns+10; i++ {
		if i > 0 {
			row.WriteByte(',')
		}
		row.WriteByte('x')
	}
	pages, _, err := renderPagesWithType(t, "text/plain", []byte(row.String()+"\n"))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	firstRow, _ := sheet["rows"].([]any)[0].([]any)
	if len(firstRow) != domain.MaxPreviewSheetColumns {
		t.Fatalf("columns in row = %d, want the cap of %d", len(firstRow), domain.MaxPreviewSheetColumns)
	}
	if truncated, _ := sheet["truncatedColumns"].(bool); !truncated {
		t.Fatal("truncatedColumns must be true")
	}
}

func TestRenderCSVTruncatesAnOversizedCell(t *testing.T) {
	huge := strings.Repeat("x", domain.MaxPreviewCellBytes+100)
	pages, _, err := renderPagesWithType(t, "text/plain", []byte(huge+",y\n"))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	firstRow, _ := sheet["rows"].([]any)[0].([]any)
	cell, _ := firstRow[0].(string)
	if cell != huge[:domain.MaxPreviewCellBytes]+"…" {
		t.Fatalf("cell length = %d, want the cap of %d and an ellipsis", len(cell), domain.MaxPreviewCellBytes)
	}
	if truncated, _ := sheet["truncatedCells"].(bool); !truncated {
		t.Fatal("truncatedCells must be true for an oversized cell")
	}
	if truncated, _ := sheet["truncatedColumns"].(bool); truncated {
		t.Fatal("no column was cut")
	}
}

// Plain prose sniffs to the exact same coarse type as CSV — text/plain — so
// this is the one place that tells them apart. A file with no delimiter on
// its first line must not be forced into a one-column "table".
func TestRenderCSVRejectsUndelimitedPlainText(t *testing.T) {
	source := "This is just a log file.\nNothing here is tabular data.\n"
	_, _, err := renderPagesWithType(t, "text/plain", []byte(source))
	if !errors.Is(err, preview.ErrUnsupported) {
		t.Fatalf("error = %v, want ErrUnsupported", err)
	}
}

func TestRenderCSVRefusesAnEmptyFile(t *testing.T) {
	// readBounded already refuses a zero-length source before the CSV parser
	// is ever reached — see preview.go's own "empty source" check, shared by
	// every renderer.
	_, _, err := renderPagesWithType(t, "text/plain", []byte(""))
	if !errors.Is(err, preview.ErrRender) {
		t.Fatalf("error = %v, want ErrRender (from the shared empty-source guard)", err)
	}
}

// A cell that looks like a spreadsheet formula-injection payload must survive
// as an inert string: CSV has no formulas of its own, and this preview never
// decides what happens if the file is later reopened in a spreadsheet
// application — only that it renders the text verbatim here.
func TestRenderCSVNeverInterpretsFormulaLikeOrHTMLCells(t *testing.T) {
	source := "note,other\n=CMD|'/c calc'!A1,x\n<script>alert(1)</script>,y\n"
	pages, _, err := renderPagesWithType(t, "text/plain", []byte(source))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	sheet := decodeSheet(t, pages[0])
	rows, _ := sheet["rows"].([]any)
	row1, _ := rows[1].([]any)
	row2, _ := rows[2].([]any)
	if row1[0] != "=CMD|'/c calc'!A1" {
		t.Fatalf("formula-like cell was altered: %v", row1[0])
	}
	if row2[0] != "<script>alert(1)</script>" {
		t.Fatalf("HTML-like cell was altered: %v", row2[0])
	}
}

// A comma is also the decimal separator in Portuguese. What separates the
// columns is what splits every line alike.
func TestRenderCSVPrefersTheDelimiterThatSplitsEveryLine(t *testing.T) {
	for name, test := range map[string]struct{ source, first string }{
		"decimal commas":       {"1,5;2,5;3,5\n4,5;5,5;6,5\n", "1,5"},
		"title before a table": {"Vendas, por mês\nJan,10\nFev,20\n", "Vendas"},
		"semicolons in a cell": {"nome,nota\nAna,boa; muito boa\nBia,ok\n", "nome"},
	} {
		t.Run(name, func(t *testing.T) {
			pages, _, err := renderPagesWithType(t, "text/plain", []byte(test.source))
			if err != nil {
				t.Fatal(err)
			}
			row := decodeSheet(t, pages[0])["rows"].([]any)[0].([]any)
			if row[0] != test.first {
				t.Fatalf("first row = %q", row)
			}
		})
	}
}

func TestRenderCSVShowsStrayQuotesAndHasNoTabs(t *testing.T) {
	pages, _, err := renderPagesWithType(t, "text/plain", []byte("item;preço\nTV 50\";1.999\nCabo;10\n"))
	if err != nil {
		t.Fatal(err)
	}
	sheet := decodeSheet(t, pages[0])
	if rows := sheet["rows"].([]any); len(rows) != 3 || rows[1].([]any)[0] != `TV 50"` {
		t.Fatalf("rows = %v", rows)
	}
	if _, ok := sheet["sheets"]; ok {
		t.Fatal("a CSV has no tabs to name")
	}
}
