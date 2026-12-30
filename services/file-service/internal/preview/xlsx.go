package preview

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"

	"github.com/nicrepository/nchat/libs/go/platform/documentguard"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

// xlsxSpreadsheetMIME is InspectDocumentContainer's own returned MIME for an
// OOXML spreadsheet — see internal/preview/document.go. Compared literally
// rather than re-detected, so a container that identifies as anything else
// (a Word or PowerPoint file with an .xlsx-shaped upload, an ODS package)
// never reaches the sheet parser at all.
const xlsxSpreadsheetMIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

const (
	xlsxWorkbookEntry      = "xl/workbook.xml"
	xlsxWorkbookRelsEntry  = "xl/_rels/workbook.xml.rels"
	xlsxSharedStringsEntry = "xl/sharedStrings.xml"
	xlsxStylesEntry        = "xl/styles.xml"
)

const xlsxWorksheetRelation = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"

// renderXLSX validates an XLSX container, reads the cached cell values of the
// sheets a reader would see, and returns one bounded sheetPreview page for each,
// the same shape CSV and ODS produce.
//
// # Why the container gate runs first
//
// InspectDocumentContainer (document.go) already rejects zip bombs, path
// traversal, excessive entry counts/expansion ratios and active-content
// markers (vbaProject.bin, ActiveX, embeddings, external links) in an
// OOXML/ODF zip — exactly the non-goals this preview must not touch
// (macros, external connections, embedded content). It also caps every entry
// at maxDocumentEntryBytes, which is what bounds the shared-string table and
// the sheet XML read below.
//
// # Why this is a stdlib parser and not a spreadsheet library
//
// The preview only ever needs the cached <v> of each cell and how to show it, the
// same thing renderODS reads from content.xml. A full spreadsheet library brings
// an evaluator, image and pivot-table handling and its own parsing surface along
// with it (GO-2026-6452 was a panic on a negative shared-string index in exactly
// the cell-value path this preview used), so the read is done with archive/zip
// and encoding/xml, the same way ODS is: every index and repeat count taken from
// the file is bounds-checked here, formulas (<f>) are never read, and nothing can
// be evaluated because there is no evaluator.
func renderXLSX(data []byte) ([][]byte, error) {
	detected, err := InspectDocumentContainer(data)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnsupported, err)
	}
	if detected != xlsxSpreadsheetMIME {
		return nil, fmt.Errorf("%w: container is not an XLSX spreadsheet", ErrUnsupported)
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("%w: invalid XLSX", ErrRender)
	}
	sheets, err := visibleXLSXSheets(zr)
	if err != nil {
		return nil, err
	}
	values := xlsxValues{formats: readXLSXFormats(zr), date1904: sheets.date1904}
	if values.shared, err = readXLSXSharedStrings(zr); err != nil {
		return nil, err
	}
	book := workbook{source: sheets.visible}
	for _, sheet := range sheets.read {
		book.add(sheet.name, func(grid *sheetGrid) error {
			body, err := readXLSXEntry(zr, sheet.part)
			if err != nil {
				return err
			}
			return parseXLSXSheet(xml.NewDecoder(bytes.NewReader(body)), values, grid)
		})
	}
	return book.pages()
}

// xlsxSheet is one tab and the package part that holds it.
type xlsxSheet struct{ name, part string }

// xlsxSheets is the tabs to read, out of the visible ones.
type xlsxSheets struct {
	read     []xlsxSheet
	visible  int
	date1904 bool
}

type xlsxWorkbook struct {
	Properties struct {
		Date1904 string `xml:"date1904,attr"`
	} `xml:"workbookPr"`
	Sheets []xlsxDeclaredSheet `xml:"sheets>sheet"`
}

type xlsxDeclaredSheet struct {
	Name       string `xml:"name,attr"`
	State      string `xml:"state,attr"`
	RelationID string `xml:"id,attr"`
}

type xlsxRelationships struct {
	Items []struct {
		ID     string `xml:"Id,attr"`
		Type   string `xml:"Type,attr"`
		Target string `xml:"Target,attr"`
	} `xml:"Relationship"`
}

// visibleXLSXSheets lists the worksheets in workbook.xml's declared order —
// exactly as a spreadsheet application would show their tabs. A sheet its author
// hid is not shown, and neither is a chart sheet, which has no cells.
func visibleXLSXSheets(zr *zip.Reader) (sheets xlsxSheets, err error) {
	var declared xlsxWorkbook
	if err := readXLSXPart(zr, xlsxWorkbookEntry, &declared); err != nil {
		return sheets, err
	}
	if len(declared.Sheets) == 0 {
		return sheets, fmt.Errorf("%w: workbook has no sheets", ErrUnsupported)
	}
	targets, err := xlsxWorksheetTargets(zr)
	if err != nil {
		return sheets, err
	}
	visible := slices.DeleteFunc(declared.Sheets, func(sheet xlsxDeclaredSheet) bool {
		return targets[sheet.RelationID] == "" || sheet.State == "hidden" || sheet.State == "veryHidden"
	})
	for _, sheet := range visible[:min(len(visible), domain.MaxPreviewSheets)] {
		part, err := documentguard.ResolveRelationship(xlsxWorkbookEntry, targets[sheet.RelationID], xlsxWorksheetRelation, hasEntry(zr))
		if err != nil {
			return sheets, fmt.Errorf("%w: invalid sheet target", ErrRender)
		}
		sheets.read = append(sheets.read, xlsxSheet{name: sheet.Name, part: part})
	}
	sheets.visible = len(visible)
	sheets.date1904 = slices.Contains([]string{"1", "true"}, declared.Properties.Date1904)
	return sheets, nil
}

func hasEntry(zr *zip.Reader) func(string) bool {
	return func(name string) bool {
		return slices.ContainsFunc(zr.File, func(entry *zip.File) bool { return entry.Name == name })
	}
}

// xlsxWorksheetTargets maps the relationships that lead to a worksheet.
func xlsxWorksheetTargets(zr *zip.Reader) (map[string]string, error) {
	var relations xlsxRelationships
	if err := readXLSXPart(zr, xlsxWorkbookRelsEntry, &relations); err != nil {
		return nil, err
	}
	targets := make(map[string]string, len(relations.Items))
	for _, relation := range relations.Items {
		if strings.HasSuffix(relation.Type, "/worksheet") {
			targets[relation.ID] = relation.Target
		}
	}
	return targets, nil
}

// readXLSXPart decodes one small XML part into target.
func readXLSXPart(zr *zip.Reader, name string, target any) error {
	body, err := readXLSXEntry(zr, name)
	if err != nil {
		return err
	}
	if err := xml.Unmarshal(body, target); err != nil {
		return fmt.Errorf("%w: invalid %s", ErrRender, name)
	}
	return nil
}

// readXLSXEntry reads one named package part, bounded by the container gate's
// own per-entry limit; a part the gate did not see cannot appear here.
func readXLSXEntry(zr *zip.Reader, name string) ([]byte, error) {
	for _, file := range zr.File {
		if strings.EqualFold(strings.ReplaceAll(file.Name, "\\", "/"), name) {
			body, err := readZipEntry(file, maxDocumentEntryBytes)
			if err != nil {
				return nil, fmt.Errorf("%w: %s could not be read", ErrRender, name)
			}
			return body, nil
		}
	}
	return nil, fmt.Errorf("%w: XLSX has no %s", ErrRender, name)
}

// nextXLSXElement advances to the next start element with the given local
// name. ok is false at the end of the document; err reports malformed XML.
func nextXLSXElement(decoder *xml.Decoder, local string) (xml.StartElement, bool, error) {
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			return xml.StartElement{}, false, nil
		}
		if err != nil {
			return xml.StartElement{}, false, err
		}
		if start, ok := token.(xml.StartElement); ok && start.Name.Local == local {
			return start, true, nil
		}
	}
}

// eachToken feeds visit every token inside start, up to but not including
// start's own end tag. visit may itself consume a nested element in full.
func eachToken(decoder *xml.Decoder, start xml.StartElement, visit func(xml.Token) error) error {
	for {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		if end, ok := token.(xml.EndElement); ok && end.Name == start.Name {
			return nil
		}
		if err := visit(token); err != nil {
			return err
		}
	}
}

// readXLSXSharedStrings loads the shared-string table, which a workbook with
// no string cells legitimately lacks. Each <si> is the concatenation of its
// <t> runs; phonetic <rPh> runs are skipped, as a spreadsheet application
// does not display them either.
func readXLSXSharedStrings(zr *zip.Reader) ([]string, error) {
	table, err := readXLSXEntry(zr, xlsxSharedStringsEntry)
	if err != nil {
		return nil, nil
	}
	decoder := xml.NewDecoder(bytes.NewReader(table))
	decoder.Strict = true
	var shared []string
	for {
		start, ok, err := nextXLSXElement(decoder, "si")
		if err != nil {
			return nil, fmt.Errorf("%w: invalid shared strings", ErrRender)
		}
		if !ok {
			return shared, nil
		}
		text, err := readXLSXText(decoder, start)
		if err != nil {
			return nil, err
		}
		shared = append(shared, text)
	}
}

// readXLSXText collects the text of every <t> under start (an <si> or <is>),
// ignoring phonetic runs, until start's own end tag.
func readXLSXText(decoder *xml.Decoder, start xml.StartElement) (string, error) {
	var text strings.Builder
	inText := false
	err := eachToken(decoder, start, func(token xml.Token) error {
		switch value := token.(type) {
		case xml.StartElement:
			if value.Name.Local == "rPh" {
				return decoder.Skip()
			}
			inText = value.Name.Local == "t"
		case xml.EndElement:
			inText = false
		case xml.CharData:
			if inText {
				text.Write(value)
			}
		}
		return nil
	})
	if err != nil {
		return "", fmt.Errorf("%w: invalid XLSX text", ErrRender)
	}
	return text.String(), nil
}

// xlsxValues is what turns a stored cell into what a reader sees.
type xlsxValues struct {
	shared   []string
	formats  []cellFormat
	date1904 bool
}

// parseXLSXSheet streams <sheetData> into grid. A row numbered past the ones
// already seen leaves the empty rows in between, as a spreadsheet application
// shows them; the grid is what bounds them, because the file's own row numbers
// are untrusted.
func parseXLSXSheet(decoder *xml.Decoder, values xlsxValues, grid *sheetGrid) error {
	decoder.Strict = true
	for number := 1; ; number++ {
		start, ok, err := nextXLSXElement(decoder, "row")
		if err != nil {
			return fmt.Errorf("%w: invalid sheet XML", ErrRender)
		}
		if !ok {
			return nil
		}
		number = max(number, xlsxRowNumber(attribute(start, "r")))
		row, err := readXLSXRow(decoder, start, values, grid)
		if err != nil {
			return err
		}
		if more, err := grid.add(number, row); !more {
			return err
		}
	}
}

// xlsxRowNumber reads a row's own number, or 0 when it has none to trust. One
// past the row cap stands for everything beyond it.
func xlsxRowNumber(raw string) int {
	number, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0
	}
	return int(min(number, domain.MaxPreviewSheetRows+1)) // #nosec G115 -- bounded by a small constant
}

// readXLSXRow reads one <row>'s cells into their column positions until the
// row's end tag.
func readXLSXRow(decoder *xml.Decoder, start xml.StartElement, values xlsxValues, grid *sheetGrid) ([]string, error) {
	var row []string
	column := 0
	err := eachToken(decoder, start, func(token xml.Token) error {
		element, ok := token.(xml.StartElement)
		if !ok || element.Name.Local != "c" {
			return nil
		}
		// The next column, unless the cell names its own.
		column++
		if named := xlsxColumn(attribute(element, "r")); named > 0 {
			column = named
		}
		value, err := readXLSXCell(decoder, element, values)
		if err != nil {
			return err
		}
		row = grid.place(row, column, value)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("%w: row could not be read", ErrRender)
	}
	return row, nil
}

// readXLSXCell reads one <c> until its end tag and returns its cached value.
// Only <v> and an inline <is> are read; a formula's <f> is never looked at,
// so a cell holding only a formula renders empty rather than as its text.
func readXLSXCell(decoder *xml.Decoder, start xml.StartElement, values xlsxValues) (string, error) {
	var cached, inline string
	err := eachToken(decoder, start, func(token xml.Token) error {
		element, ok := token.(xml.StartElement)
		if !ok {
			return nil
		}
		var err error
		switch element.Name.Local {
		case "v":
			cached, err = readXLSXElementText(decoder, element)
		case "is":
			inline, err = readXLSXText(decoder, element)
		default:
			err = decoder.Skip()
		}
		return err
	})
	if err != nil {
		return "", fmt.Errorf("%w: cell could not be read", ErrRender)
	}
	if attribute(start, "t") == "inlineStr" {
		return inline, nil
	}
	return values.show(attribute(start, "t"), attribute(start, "s"), cached)
}

func readXLSXElementText(decoder *xml.Decoder, start xml.StartElement) (string, error) {
	var text strings.Builder
	err := eachToken(decoder, start, func(token xml.Token) error {
		if value, ok := token.(xml.CharData); ok {
			text.Write(value)
		}
		return nil
	})
	return text.String(), err
}

// show resolves a cell's displayed text from its type and its number format.
func (v xlsxValues) show(cellType, style, cached string) (string, error) {
	switch cellType {
	case "s":
		return xlsxSharedString(cached, v.shared)
	case "b":
		return xlsxBool(cached), nil
	case "", "n":
		var format cellFormat
		if index, err := strconv.Atoi(style); err == nil && index >= 0 && index < len(v.formats) {
			format = v.formats[index]
		}
		return format.show(cached, v.date1904), nil
	default:
		// "str", "d" and "e" display their cached text as stored.
		return cached, nil
	}
}

func xlsxBool(cached string) string {
	switch strings.TrimSpace(cached) {
	case "":
		return ""
	case "1":
		return "VERDADEIRO"
	default:
		return "FALSO"
	}
}

// xlsxSharedString resolves a shared-string cell. The index comes straight
// from the file and is checked on both bounds before it indexes anything —
// a negative or out-of-range index is a malformed cell, refused as ErrRender,
// never a panic (GO-2026-6452). A cell with no <v> at all is simply empty.
func xlsxSharedString(cached string, shared []string) (string, error) {
	raw := strings.TrimSpace(cached)
	if raw == "" {
		return "", nil
	}
	index, err := strconv.Atoi(raw)
	if err != nil || index < 0 || index >= len(shared) {
		return "", fmt.Errorf("%w: invalid shared string index", ErrRender)
	}
	return shared[index], nil
}

// xlsxColumn converts the column letters of a cell reference such as "C12"
// into a 1-based index, or 0 when the reference has none. More than three
// letters is past any spreadsheet's last column and is reported as one past
// the preview's column cap, so the caller neither trusts nor allocates for it.
func xlsxColumn(ref string) int {
	column := 0
	letters := 0
	for _, r := range ref {
		if r < 'A' || r > 'Z' {
			break
		}
		letters++
		if letters > 3 {
			return domain.MaxPreviewSheetColumns + 1
		}
		column = column*26 + int(r-'A') + 1
	}
	return column
}
