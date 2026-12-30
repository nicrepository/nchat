package preview

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

func fillSheet(text string, rows, columns int) func(*sheetGrid) error {
	return func(grid *sheetGrid) error {
		for number := 1; number <= rows; number++ {
			var row []string
			for column := 1; column <= columns; column++ {
				row = grid.place(row, column, text)
			}
			if more, err := grid.add(number, row); !more {
				return err
			}
		}
		return nil
	}
}

// Rows, columns and cell length are each bounded, and still multiply to hundreds
// of megabytes. The bytes are what is really bounded, here in what is stored.
func TestWorkbookIsBoundedInBytes(t *testing.T) {
	book := workbook{source: domain.MaxPreviewSheets}
	hostile := strings.Repeat("<", domain.MaxPreviewCellBytes) // six bytes each, once encoded
	for !book.full() {
		book.add("aba", fillSheet(hostile, domain.MaxPreviewSheetRows, domain.MaxPreviewSheetColumns))
	}
	pages, err := book.pages()
	if err != nil {
		t.Fatal(err)
	}
	const overhead = 4096
	total := 0
	for i, page := range pages {
		if len(page) > domain.MaxPreviewSheetBytes+overhead {
			t.Fatalf("sheet %d has %d bytes", i+1, len(page))
		}
		if !decodeSheet(t, page).TruncatedRows {
			t.Fatalf("sheet %d does not say it was cut", i+1)
		}
		total += len(page)
	}
	if total > domain.MaxPreviewWorkbookBytes+len(pages)*overhead {
		t.Fatalf("workbook has %d bytes", total)
	}
}

func TestSheetCutsACellBetweenCharacters(t *testing.T) {
	var grid sheetGrid
	row := grid.place(nil, 1, "x"+strings.Repeat("é", domain.MaxPreviewCellBytes))
	if want := "x" + strings.Repeat("é", domain.MaxPreviewCellBytes/2-1) + "…"; row[0] != want {
		t.Fatalf("cut to %d bytes", len(row[0]))
	}
}

func TestWorkbookKeepsTheTabsThatCouldBeRead(t *testing.T) {
	broken := errors.New("broken")
	book := workbook{source: 3}
	book.add("vazia", func(*sheetGrid) error { return nil })
	book.add("quebrada", func(*sheetGrid) error { return broken })
	book.add("cortada", func(grid *sheetGrid) error {
		if err := fillSheet("x", 2, 1)(grid); err != nil {
			return err
		}
		return broken
	})
	pages, err := book.pages()
	if err != nil {
		t.Fatal(err)
	}
	empty, unreadable, cut := decodeSheet(t, pages[0]), decodeSheet(t, pages[1]), decodeSheet(t, pages[2])
	if empty.Unreadable || !unreadable.Unreadable || cut.Unreadable || !cut.TruncatedRows || len(cut.Rows) != 2 {
		t.Fatalf("empty %+v, unreadable %+v, cut %+v", empty, unreadable, cut)
	}

	book = workbook{source: 1}
	book.add("quebrada", func(*sheetGrid) error { return broken })
	if _, err := book.pages(); !errors.Is(err, broken) {
		t.Fatalf("error = %v", err)
	}
}

func TestSheetNameIsOneLineOfVisibleText(t *testing.T) {
	for name, want := range map[string]string{
		"Resumo":                   "Resumo",
		"  Jan\n\u202eFev\x00 ":    "Jan Fev",
		"":                         "Planilha 3",
		strings.Repeat("ã", 100):   strings.Repeat("ã", maxSheetNameRunes) + "…",
		"<img src=x onerror=1>":    "<img src=x onerror=1>",
		"Relatório de vendas 2027": "Relatório de vendas 2027",
	} {
		if got := sheetName(name, 3); got != want {
			t.Errorf("sheetName(%q) = %q, want %q", name, got, want)
		}
	}
}

// The limits exist to make the worst file cheap. Generous, so a slow machine does
// not fail it: it catches work that grows with the file, not a slow second.
func TestSpreadsheetLimitsKeepTheWorkBounded(t *testing.T) {
	line := strings.Repeat("abcdefgh;", 20) + "fim\n"
	data := []byte(strings.Repeat(line, domain.MaxPreviewSourceBytes/len(line)))
	started := time.Now()
	pages, err := renderCSV(data)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("a %d MB file took %s", len(data)>>20, elapsed)
	}
	if got := decodeSheet(t, pages[0]); len(got.Rows) != domain.MaxPreviewSheetRows || !got.TruncatedRows {
		t.Fatalf("%d rows", len(got.Rows))
	}
}

func BenchmarkRenderCSV(b *testing.B) {
	data := []byte(strings.Repeat("2026-12-30;Ana;1.234,50;ok\n", domain.MaxPreviewSheetRows))
	b.SetBytes(int64(len(data)))
	for b.Loop() {
		if _, err := renderCSV(data); err != nil {
			b.Fatal(err)
		}
	}
}

func TestCellFormatShowsWhatASpreadsheetShows(t *testing.T) {
	for _, test := range []struct{ code, stored, want string }{
		{"", "0.30000000000000004", "0,3"},
		{"General", "-1234.5", "-1234,5"},
		{"General", "12345678901", "12345678901"},
		{"General", "1e+20", "1E+20"},
		{"General", "not a number", "not a number"},
		{"0", "2.5", "3"},
		{"0.00", "1.005", "1,01"},
		{"0.0#", "1.50", "1,5"},
		{"00000", "1310", "01310"},
		{"#,##0.00", "1234567.891", "1.234.567,89"},
		{"#,##0", "-999.6", "-1.000"},
		{"0.00", "-0.001", "0,00"},
		{"0.0%", "0.125", "12,5%"},
		{`"R$" #,##0.00`, "-1234.5", "-R$ 1.234,50"},
		{"[$R$-416] #,##0.00;[Red]-[$R$-416] #,##0.00", "10", "R$ 10,00"},
		{`_-"R$"\ * #,##0.00_-;\-"R$"\ * #,##0.00_-`, "3", "R$ 3,00"},
		{"#,##0.00 [$€-407]", "3", "3,00 €"},
		{"dd/mm/yyyy", "45658", "01/01/2025"},
		{"m/d/yy", "45658.75", "01/01/2025"},
		{"yyyy-mm-dd hh:mm", "45658.75", "01/01/2025 18:00"},
		{"hh:mm dd/mm/yyyy", "45658.75", "01/01/2025 18:00"},
		{"mmm/yy", "45658", "01/2025"},
		{"h:mm AM/PM", "0.75", "18:00"},
		{"mm:ss", "0.0007060185", "00:01:01"},
		{"dd/mm/yyyy", "1", "01/01/1900"},
		{"dd/mm/yyyy", "-1", "-1"},
		{"dd/mm/yyyy", "99999999999", "99999999999"},
		{"[h]:mm", "1.5", "36:00"},
		{"[h]:mm:ss", "1.0000115741", "24:00:01"},
		{"[h]:mm", "-1", "-1"},
		// Not known: the number itself, never a guess.
		{"# ?/?", "0.5", "0,5"},
		{"0.00E+00", "1234", "1234"},
		{`000"."000"-"00`, "12345678", "12345678"},
		{"#,##0,", "1234567", "1234567"},
		{`0.00"`, "1.5", "1,5"},
		{"[Red", "1.5", "1,5"},
		{"0.00000000000000000000", "0.1", "0,1"},
		{strings.Repeat(`"x"`, maxFormatCode) + "0", "7", "7"},
	} {
		if got := parseCellFormat(test.code).show(test.stored, false); got != test.want {
			t.Errorf("%q in %q = %q, want %q", test.stored, test.code, got, test.want)
		}
	}
	if got := parseCellFormat("dd/mm/yyyy").show("0", true); got != "01/01/1904" {
		t.Errorf("1904 workbook: %q", got)
	}
}

func FuzzParseCellFormat(f *testing.F) {
	for _, code := range []string{`"R$" #,##0.00`, "[h]:mm:ss", `\é_é*é0`, "dd/mm/yyyy", "[$", `"`} {
		f.Add(code, 45658.5)
	}
	f.Fuzz(func(t *testing.T, code string, value float64) {
		shown := parseCellFormat(code).show(fmt.Sprint(value), false)
		if len(shown) > 2*maxFormatCode+400 {
			t.Fatalf("%d bytes for one number", len(shown))
		}
		if _, err := json.Marshal(shown); err != nil {
			t.Fatal(err)
		}
	})
}

// The same workbook, written by LibreOffice in both formats, is read the same
// way: values as the author sees them, and nothing of what they kept hidden.
func TestRealWorkbooksReadAsTheirAuthorSeesThem(t *testing.T) {
	want := [][]string{
		{"Vendas de janeiro"},
		{"Data", "Valor", "Margem", "Horas", "Fechado", "CEP"},
		{"15/01/2027", "-R$ 1.234,50", "12,5%", "36:05", "VERDADEIRO", "01310-100"},
		{"Total", "-R$ 2.469,00"},
	}
	for _, name := range []string{"workbook-tabs.xlsx", "workbook-tabs.ods"} {
		t.Run(name, func(t *testing.T) {
			pages := renderCorpus(t, name)
			first := decodeSheet(t, pages[0])
			if !reflect.DeepEqual(first.Rows, want) || !reflect.DeepEqual(first.Sheets, []string{"Resumo & metas", "Vazia"}) {
				t.Fatalf("tabs %q, rows %q", first.Sheets, first.Rows)
			}
			if kept := regexp.MustCompile("Salários|Segredo|interno").Find(bytes.Join(pages, nil)); kept != nil {
				t.Fatalf("%q reached the preview", kept)
			}
		})
	}
}

func renderCorpus(t *testing.T, name string) [][]byte {
	t.Helper()
	file, err := os.DirFS("../filepolicy/testdata").Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	pages, _, err := New().Render(t.Context(), "application/zip", file)
	if err != nil {
		t.Fatal(err)
	}
	return pages
}
