package preview

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

func odsFixture(t *testing.T, content string) []byte {
	t.Helper()
	return zipFixture(t, map[string]string{
		"mimetype": "application/vnd.oasis.opendocument.spreadsheet",
		"content.xml": `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
 xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
 xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
 xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
 <office:body><office:spreadsheet>` + content + `</office:spreadsheet></office:body>
</office:document-content>`,
	})
}

func TestBoundedRepeatRejectsANegativeMaximum(t *testing.T) {
	if got := boundedRepeat("5", -1); got != 0 {
		t.Fatalf("boundedRepeat(%q, -1) = %d, want 0", "5", got)
	}
}

func TestBoundedRepeatCapsAtMaximumAndPassesThroughValidValues(t *testing.T) {
	if got := boundedRepeat("", 10); got != 1 {
		t.Fatalf("empty repeat = %d, want 1", got)
	}
	if got := boundedRepeat("3", 10); got != 3 {
		t.Fatalf("in-range repeat = %d, want 3", got)
	}
	if got := boundedRepeat("50", 10); got != 10 {
		t.Fatalf("over-max repeat = %d, want capped at 10", got)
	}
	if got := boundedRepeat("not-a-number", 10); got != 10 {
		t.Fatalf("unparseable repeat = %d, want capped at 10", got)
	}
}

func decodeSheet(t *testing.T, page []byte) sheetPreview {
	t.Helper()
	var got sheetPreview
	if err := json.Unmarshal(page, &got); err != nil {
		t.Fatalf("decode sheet preview: %v", err)
	}
	return got
}

func TestRenderODSReadsEverySheetAndCachedFormulaValue(t *testing.T) {
	data := odsFixture(t, `<table:table table:name="First">
 <table:table-row>
  <table:table-cell office:value-type="string"><text:p>Nome</text:p></table:table-cell>
  <table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell>
  <table:table-cell table:formula="of:=1+1" office:value-type="float" office:value="2"><text:p>cached 2</text:p></table:table-cell>
 </table:table-row>
</table:table><table:table table:name="Second"><table:table-row><table:table-cell><text:p>other</text:p></table:table-cell></table:table-row></table:table>`)

	pages, contentType, err := New().Render(context.Background(), "application/zip", strings.NewReader(string(data)))
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	if contentType != domain.PreviewContentTypeSheet || len(pages) != 2 {
		t.Fatalf("content type/pages = %q/%d", contentType, len(pages))
	}
	got := decodeSheet(t, pages[0])
	if len(got.Rows) != 1 || strings.Join(got.Rows[0], "|") != "Nome|42|cached 2" {
		t.Fatalf("rows = %#v", got.Rows)
	}
	if strings.Contains(string(pages[0]), "of:=") || strings.Contains(string(pages[0]), "other") {
		t.Fatalf("formula or later sheet leaked: %s", pages[0])
	}
	if strings.Join(got.Sheets, "|") != "First|Second" || got.SourceSheets != 2 {
		t.Fatalf("sheets = %v of %d", got.Sheets, got.SourceSheets)
	}
	if second := decodeSheet(t, pages[1]); len(second.Rows) != 1 || second.Rows[0][0] != "other" || second.Sheets != nil {
		t.Fatalf("second sheet = %+v", second)
	}
}

func TestRenderODSBoundsRepeatedRowsAndColumns(t *testing.T) {
	data := odsFixture(t, `<table:table table:name="First"><table:table-row table:number-rows-repeated="999999">
 <table:table-cell table:number-columns-repeated="999999" office:value-type="string"><text:p>x</text:p></table:table-cell>
</table:table-row></table:table>`)

	pages, _, err := New().Render(context.Background(), "application/zip", strings.NewReader(string(data)))
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	got := decodeSheet(t, pages[0])
	if len(got.Rows) != domain.MaxPreviewSheetRows || len(got.Rows[0]) != domain.MaxPreviewSheetColumns {
		t.Fatalf("bounded dimensions = %dx%d", len(got.Rows), len(got.Rows[0]))
	}
	if !got.TruncatedRows || !got.TruncatedColumns {
		t.Fatalf("truncation flags = rows:%v columns:%v", got.TruncatedRows, got.TruncatedColumns)
	}
}

// LibreOffice fills the rest of a formatted sheet with repeated blank cells and
// rows. They are not data, and showing the data alone cuts nothing.
func TestRenderODSIgnoresTheBlankCellsAfterTheData(t *testing.T) {
	data := odsFixture(t, `<table:table table:name="Custos">
 <table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16383"/></table:table-row>
 <table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>
 <table:table-row><table:covered-table-cell><text:p>under a merge</text:p></table:covered-table-cell><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row>
 <table:table-row table:number-rows-repeated="1048572"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>
</table:table>`)
	pages, _, err := New().Render(context.Background(), "application/zip", strings.NewReader(string(data)))
	if err != nil {
		t.Fatal(err)
	}
	got := decodeSheet(t, pages[0])
	if encoded, _ := json.Marshal(got.Rows); string(encoded) != `[["a"],[],[],["","b"]]` {
		t.Fatalf("rows = %s", encoded)
	}
	if got.TruncatedRows || got.TruncatedColumns || len(got.Columns) != 2 {
		t.Fatalf("sheet = %+v", got)
	}
}

func TestRenderODSLeavesOutHiddenTablesAndComments(t *testing.T) {
	data := odsFixture(t, `</office:spreadsheet></office:body><office:automatic-styles
  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0">
  <style:style style:name="shown"><style:table-properties table:display="true"/></style:style>
  <style:style style:name="off"><style:table-properties table:display="false"/></style:style>
 </office:automatic-styles><office:body><office:spreadsheet>
 <table:table table:name="Salários" table:style-name="off"><table:table-row><table:table-cell><text:p>oculto</text:p></table:table-cell></table:table-row></table:table>
 <table:table table:name="Resumo" table:style-name="shown"><table:table-row>
  <table:table-cell><office:annotation><text:p>rascunho</text:p></office:annotation><text:p>visto</text:p><text:p>em<text:s/>junho</text:p></table:table-cell>
 </table:table-row></table:table>`)
	pages, _, err := New().Render(context.Background(), "application/zip", strings.NewReader(string(data)))
	if err != nil {
		t.Fatal(err)
	}
	got := decodeSheet(t, pages[0])
	if len(pages) != 1 || got.SourceSheets != 1 || got.Sheets[0] != "Resumo" || got.Rows[0][0] != "visto\nem junho" {
		t.Fatalf("pages = %d, sheet = %+v", len(pages), got)
	}
}

func TestRenderODSReadsNoMoreThanTheSheetLimit(t *testing.T) {
	var tables strings.Builder
	for range domain.MaxPreviewSheets + 5 {
		tables.WriteString(`<table:table><table:table-row><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row></table:table>`)
	}
	pages, _, err := New().Render(context.Background(), "application/zip", strings.NewReader(string(odsFixture(t, tables.String()))))
	if err != nil {
		t.Fatal(err)
	}
	got := decodeSheet(t, pages[0])
	if len(pages) != domain.MaxPreviewSheets || got.SourceSheets != domain.MaxPreviewSheets+5 || got.Sheets[1] != "Planilha 2" {
		t.Fatalf("pages = %d, source = %d, names = %v", len(pages), got.SourceSheets, got.Sheets)
	}
}

func TestRenderODSShowsWhatEachCellShows(t *testing.T) {
	data := odsFixture(t, `<table:table table:name="Aba">
 <table:shapes><table:table-row><table:table-cell><text:p>desenho</text:p></table:table-cell></table:table-row></table:shapes>
 <table:table-row>
  <table:table-cell office:value-type="float" office:value="7"/>
  <table:table-cell office:value-type="date" office:date-value="2027-01-15"/>
  <table:table-cell><text:p>um<text:tab/>dois<text:line-break/>tres<office:annotation><text:p>nota</text:p></office:annotation></text:p></table:table-cell>
  <text:soft-page-break/>
  <table:table-cell><text:p>linha 1</text:p><text:p>linha 2</text:p></table:table-cell>
 </table:table-row>
</table:table>`)
	pages, _, err := New().Render(t.Context(), "application/zip", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"7", "2027-01-15", "um dois tres", "linha 1\nlinha 2"}}
	if got := decodeSheet(t, pages[0]).Rows; !reflect.DeepEqual(got, want) {
		t.Fatalf("rows = %q, want %q", got, want)
	}
}

func TestRenderODSRefusesAPackageItCannotRead(t *testing.T) {
	const mime = "application/vnd.oasis.opendocument.spreadsheet"
	for name, test := range map[string]struct {
		files map[string]string
		want  error
	}{
		"not a zip":       {nil, ErrUnsupported},
		"another package": {map[string]string{"mimetype": "application/vnd.oasis.opendocument.text"}, ErrUnsupported},
		"no content":      {map[string]string{"mimetype": mime}, ErrRender},
	} {
		t.Run(name, func(t *testing.T) {
			data := []byte("PK")
			if test.files != nil {
				data = zipFixture(t, test.files)
			}
			if _, err := renderODS(data); !errors.Is(err, test.want) {
				t.Fatalf("error = %v, want %v", err, test.want)
			}
		})
	}
}

// The gate in front of the reader only lets well-formed XML through. The reader
// does not count on it.
func TestODSReaderStopsAtBrokenXML(t *testing.T) {
	const head = `<table:table xmlns:table="t" xmlns:text="x" table:name="Aba">`
	for _, broken := range []string{
		head,
		head + `<table:table-row>`,
		head + `<table:table-row><table:table-cell>`,
		head + `<table:table-row><table:table-cell><text:p>a`,
		head + `<table:table-row><table:covered-table-cell>`,
	} {
		decoder := xml.NewDecoder(strings.NewReader(broken))
		start, err := decoder.Token()
		if err != nil {
			t.Fatal(err)
		}
		grid := sheetGrid{budget: domain.MaxPreviewSheetBytes}
		if err := parseODSTable(decoder, start.(xml.StartElement), &grid); !errors.Is(err, ErrRender) {
			t.Errorf("%s: error = %v", broken, err)
		}
	}
}
