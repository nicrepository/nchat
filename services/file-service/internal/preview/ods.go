package preview

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

const odsSpreadsheetMIME = "application/vnd.oasis.opendocument.spreadsheet"

// renderODS streams the visible tables of content.xml, one page for each. It
// never interprets a formula: only persisted text (or, when absent, the persisted
// office value) is copied into the preview.
func renderODS(data []byte) ([][]byte, error) {
	detected, err := InspectDocumentContainer(data)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnsupported, err)
	}
	if detected != odsSpreadsheetMIME {
		return nil, fmt.Errorf("%w: container is not an ODS spreadsheet", ErrUnsupported)
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("%w: invalid ODS", ErrRender)
	}
	var content *zip.File
	for _, file := range zr.File {
		if strings.EqualFold(file.Name, "content.xml") {
			content = file
			break
		}
	}
	if content == nil {
		return nil, fmt.Errorf("%w: ODS has no content.xml", ErrRender)
	}
	r, err := content.Open()
	if err != nil {
		return nil, fmt.Errorf("%w: open ODS content", ErrRender)
	}
	defer func() { _ = r.Close() }()
	return parseODSContent(xml.NewDecoder(io.LimitReader(r, maxDocumentEntryBytes+1)))
}

func parseODSContent(decoder *xml.Decoder) ([][]byte, error) {
	decoder.Strict = true
	content := odsContent{hidden: map[string]bool{}}
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			return content.book.pages()
		}
		if err != nil {
			return nil, fmt.Errorf("%w: invalid ODS XML", ErrRender)
		}
		if start, ok := token.(xml.StartElement); ok {
			if err := content.read(decoder, start); err != nil {
				return nil, err
			}
		}
	}
}

// odsContent is what content.xml has said so far. Styles come before the tables,
// and one of them is what hides a table.
type odsContent struct {
	book   workbook
	style  string
	hidden map[string]bool
}

func (c *odsContent) read(decoder *xml.Decoder, start xml.StartElement) error {
	switch start.Name.Local {
	case "style":
		c.style = attribute(start, "name")
	case "table-properties":
		c.hidden[c.style] = attribute(start, "display") == "false"
	case "table":
		return c.table(decoder, start)
	}
	return nil
}

// table reads one table as the next tab, or steps over one that is hidden or past
// the limit. Either way the decoder ends after it.
func (c *odsContent) table(decoder *xml.Decoder, start xml.StartElement) error {
	skip := c.hidden[attribute(start, "style-name")]
	if !skip {
		c.book.source++
	}
	if skip || c.book.full() {
		if err := decoder.Skip(); err != nil {
			return fmt.Errorf("%w: invalid ODS XML", ErrRender)
		}
		return nil
	}
	c.book.add(attribute(start, "name"), func(grid *sheetGrid) error { return parseODSTable(decoder, start, grid) })
	return nil
}

func parseODSTable(decoder *xml.Decoder, start xml.StartElement, grid *sheetGrid) error {
	rows := odsRows{grid: grid, next: 1}
	err := eachToken(decoder, start, func(token xml.Token) error {
		element, ok := token.(xml.StartElement)
		switch {
		case !ok:
			return nil
		case element.Name.Local == "table-row":
			return rows.read(decoder, element)
		case element.Name.Local == "shapes":
			return decoder.Skip()
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("%w: invalid ODS table", ErrRender)
	}
	return nil
}

// odsRows places each row, as many times as it says it repeats.
type odsRows struct {
	grid *sheetGrid
	next int
	full bool
}

func (r *odsRows) read(decoder *xml.Decoder, start xml.StartElement) error {
	if r.full {
		return decoder.Skip()
	}
	row, err := readODSRow(decoder, start, r.grid)
	if err != nil {
		return err
	}
	repeat := boundedRepeat(attribute(start, "number-rows-repeated"), domain.MaxPreviewSheetRows+1)
	for i := 0; i < repeat && len(row) > 0 && !r.full; i++ {
		more, err := r.grid.add(r.next+i, row)
		if err != nil {
			return err
		}
		r.full = !more
	}
	r.next = min(r.next+repeat, domain.MaxPreviewSheetRows+1)
	return nil
}

func readODSRow(decoder *xml.Decoder, start xml.StartElement, grid *sheetGrid) ([]string, error) {
	var row []string
	column := 1
	err := eachToken(decoder, start, func(token xml.Token) error {
		element, ok := token.(xml.StartElement)
		if !ok {
			return nil
		}
		value := ""
		var err error
		switch element.Name.Local {
		case "table-cell":
			value, err = readODSCell(decoder, element)
		case "covered-table-cell":
			// Under a merged cell: there, but never seen.
			err = decoder.Skip()
		default:
			return decoder.Skip()
		}
		if err != nil {
			return err
		}
		repeat := boundedRepeat(attribute(element, "number-columns-repeated"), domain.MaxPreviewSheetColumns+1)
		for i := 0; i < repeat && value != ""; i++ {
			row = grid.place(row, column+i, value)
		}
		column = min(column+repeat, domain.MaxPreviewSheetColumns+1)
		return nil
	})
	return row, err
}

// readODSCell returns the text a cell shows: its paragraphs, and nothing of what
// may hang from it, such as a comment or a picture.
func readODSCell(decoder *xml.Decoder, start xml.StartElement) (string, error) {
	var paragraphs []string
	err := eachToken(decoder, start, func(token xml.Token) error {
		element, ok := token.(xml.StartElement)
		switch {
		case !ok:
			return nil
		case element.Name.Local != "p":
			return decoder.Skip()
		}
		text, err := readODSParagraph(decoder, element)
		paragraphs = append(paragraphs, text)
		return err
	})
	if err != nil {
		return "", err
	}
	if text := strings.TrimSpace(strings.Join(paragraphs, "\n")); text != "" {
		return text, nil
	}
	for _, name := range []string{"string-value", "value", "date-value", "time-value", "boolean-value"} {
		if value := attribute(start, name); value != "" {
			return value, nil
		}
	}
	return "", nil
}

func readODSParagraph(decoder *xml.Decoder, start xml.StartElement) (string, error) {
	var text strings.Builder
	err := eachToken(decoder, start, func(token xml.Token) error {
		switch value := token.(type) {
		case xml.CharData:
			text.Write(value)
		case xml.StartElement:
			switch value.Name.Local {
			case "s", "tab", "line-break":
				text.WriteByte(' ')
			case "annotation", "frame":
				return decoder.Skip()
			}
		}
		return nil
	})
	return text.String(), err
}

func attribute(element xml.StartElement, local string) string {
	for _, attr := range element.Attr {
		if attr.Name.Local == local {
			return attr.Value
		}
	}
	return ""
}

// boundedRepeat caps an untrusted ODS "repeated" attribute at maximum, which
// is always one of the package's own small, positive preview-size constants
// (see the two call sites) — never derived from the document itself, which is
// what makes the int/uint64 conversions below safe despite gosec's G115
// flagging any such conversion on its own.
func boundedRepeat(raw string, maximum int) int {
	if raw == "" {
		return 1
	}
	if maximum < 0 {
		return 0
	}
	n, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || n == 0 || n > uint64(maximum) { // #nosec G115 -- maximum is validated non-negative above
		return maximum
	}
	return int(n) // #nosec G115 -- n <= uint64(maximum) was just checked, and maximum is always small
}
