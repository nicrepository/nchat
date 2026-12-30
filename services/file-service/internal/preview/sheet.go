package preview

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

// sheetPreview is the one bounded shape every spreadsheet/CSV preview
// produces, JSON-encoded and stored exactly like a rendered page: one page per
// tab. See domain.PreviewContentTypeSheet's own comment for why this is a
// private, versioned type rather than bare JSON.
//
// Cell values are never interpreted: no HTML entity decoding, no formula
// evaluation (a cell beginning with =, +, - or @ is passed through verbatim,
// because whether that string is safe to reopen in a spreadsheet application is
// a decision for whatever the user does with the download, not for this
// preview). This struct's own field names, chosen deliberately, are the whole
// safety contract: it can hold only string cells in a bounded grid, never a
// formula, a macro or a reference to anything external.
type sheetPreview struct {
	// Sheets names every tab that was read, in order, and SourceSheets counts the
	// ones a reader would see in the file. Both are on the first page only, and
	// absent for a CSV, which has no tabs.
	Sheets       []string `json:"sheets,omitempty"`
	SourceSheets int      `json:"sourceSheets,omitempty"`
	// Unreadable marks a tab whose content could not be read when others could.
	Unreadable bool `json:"unreadable,omitempty"`

	Columns       []string   `json:"columns"`
	Rows          [][]string `json:"rows"`
	TruncatedRows bool       `json:"truncatedRows"`
	// TruncatedColumns is set when a cell with content was past
	// domain.MaxPreviewSheetColumns.
	TruncatedColumns bool `json:"truncatedColumns"`
	// TruncatedCells is set when a cell was longer than domain.MaxPreviewCellBytes.
	TruncatedCells bool `json:"truncatedCells,omitempty"`
	// TotalRowsRead is len(Rows) — how many rows this preview actually holds,
	// never the source's true row count. Reading far enough to count what was
	// truncated away would undo the row cap as a cost bound.
	TotalRowsRead int `json:"totalRowsRead"`
}

// maxSheetNameRunes is longer than any name a spreadsheet application accepts.
const maxSheetNameRunes = 64

// sheetGrid collects the cells of one sheet within the limits. Only content
// takes room: the blank rows and columns that formatting leaves after the data
// are never written, and never counted as something that was cut.
type sheetGrid struct {
	preview sheetPreview
	columns int
	budget  int
}

// place puts value at a 1-based column of a row being read.
func (g *sheetGrid) place(row []string, column int, value string) []string {
	if value == "" {
		return row
	}
	if column > domain.MaxPreviewSheetColumns {
		g.preview.TruncatedColumns = true
		return row
	}
	if len(value) > domain.MaxPreviewCellBytes {
		value = strings.ToValidUTF8(value[:domain.MaxPreviewCellBytes], "") + "…"
		g.preview.TruncatedCells = true
	}
	for len(row) < column {
		row = append(row, "")
	}
	row[column-1] = value
	return row
}

// add writes a row at its 1-based number, leaving the ones before it blank. It
// reports false once the sheet can take nothing more.
func (g *sheetGrid) add(number int, row []string) (bool, error) {
	if len(row) == 0 {
		return true, nil
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		return false, fmt.Errorf("%w: encode sheet row", ErrRender)
	}
	const blankRow = len("[],")
	cost := len(encoded) + 1 + max(0, number-len(g.preview.Rows)-1)*blankRow
	if number > domain.MaxPreviewSheetRows || cost > g.budget {
		g.preview.TruncatedRows = true
		return false, nil
	}
	g.budget -= cost
	for len(g.preview.Rows) < number-1 {
		g.preview.Rows = append(g.preview.Rows, []string{})
	}
	g.preview.Rows = append(g.preview.Rows, row)
	g.columns = max(g.columns, len(row))
	return true, nil
}

// workbook collects the tabs of one file, each within what the ones before it
// left of the budget.
type workbook struct {
	sheets []sheetPreview
	names  []string
	source int
	used   int
	err    error
}

// full reports that no further tab will be read.
func (w *workbook) full() bool { return len(w.sheets) == domain.MaxPreviewSheets }

// add reads one more tab. One that fails keeps the rows it had, and never costs
// the reader the other tabs.
func (w *workbook) add(name string, read func(*sheetGrid) error) {
	budget := min(domain.MaxPreviewSheetBytes, domain.MaxPreviewWorkbookBytes-w.used)
	grid := sheetGrid{preview: sheetPreview{Rows: [][]string{}}, budget: budget}
	if err := read(&grid); err != nil {
		w.err = err
		grid.preview.Unreadable = len(grid.preview.Rows) == 0
		grid.preview.TruncatedRows = !grid.preview.Unreadable
	}
	w.used += budget - grid.budget
	grid.preview.TotalRowsRead = len(grid.preview.Rows)
	grid.preview.Columns = columnLabels(grid.columns)
	w.sheets = append(w.sheets, grid.preview)
	w.names = append(w.names, sheetName(name, len(w.sheets)))
}

// pages encodes what was read, one page per tab. A file with nothing to show in
// any of them has no preview.
func (w *workbook) pages() ([][]byte, error) {
	rows := 0
	for _, sheet := range w.sheets {
		rows += len(sheet.Rows)
	}
	switch {
	case rows == 0 && w.err != nil:
		return nil, w.err
	case rows == 0:
		return nil, fmt.Errorf("%w: spreadsheet has no content", ErrUnsupported)
	}
	if w.source > 0 {
		w.sheets[0].Sheets, w.sheets[0].SourceSheets = w.names, w.source
	}
	pages := make([][]byte, len(w.sheets))
	for i, sheet := range w.sheets {
		page, err := json.Marshal(sheet)
		if err != nil {
			return nil, fmt.Errorf("%w: encode sheet preview", ErrRender)
		}
		pages[i] = page
	}
	return pages, nil
}

// sheetName is a tab's name as one short line of visible text.
func sheetName(name string, position int) string {
	name = strings.Join(strings.FieldsFunc(name, func(r rune) bool {
		return unicode.IsSpace(r) || !unicode.IsPrint(r)
	}), " ")
	if utf8.RuneCountInString(name) > maxSheetNameRunes {
		name = string([]rune(name)[:maxSheetNameRunes]) + "…"
	}
	if name == "" {
		return fmt.Sprintf("Planilha %d", position)
	}
	return name
}

// columnLabels builds spreadsheet-style positional column names — A, B, ...,
// Z, AA, AB, ....
func columnLabels(count int) []string {
	labels := make([]string, count)
	for i := range labels {
		labels[i] = columnLabel(i)
	}
	return labels
}

func columnLabel(index int) string {
	var label []byte
	for {
		label = append([]byte{byte('A' + index%26)}, label...)
		index = index/26 - 1
		if index < 0 {
			break
		}
	}
	return string(label)
}
