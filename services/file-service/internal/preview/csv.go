package preview

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"
)

// utf16BOM matches either byte order of a UTF-16 BOM. The upload policy accepts
// only UTF-8, so a UTF-16 CSV can only come from before it: an expected absence,
// not a failure.
var (
	utf16LEBOM = []byte{0xFF, 0xFE}
	utf16BEBOM = []byte{0xFE, 0xFF}
	utf8BOM    = []byte{0xEF, 0xBB, 0xBF}
)

// renderCSV validates and parses a CSV file into the bounded sheetPreview
// shape, returned as its single JSON page.
//
// Nothing here executes anything in the file: encoding/csv only splits text
// on a delimiter, and every cell it yields is taken as an opaque string.
func renderCSV(data []byte) ([][]byte, error) {
	switch {
	case bytes.HasPrefix(data, utf16LEBOM), bytes.HasPrefix(data, utf16BEBOM):
		return nil, fmt.Errorf("%w: UTF-16 CSV is not supported", ErrUnsupported)
	case bytes.HasPrefix(data, utf8BOM):
		data = data[len(utf8BOM):]
	}
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("%w: CSV is not valid UTF-8", ErrUnsupported)
	}

	delimiter, structured := sniffDelimiter(data)
	if !structured {
		// text/plain also covers ordinary prose — a log, a README, a code
		// snippet — that merely happens to be readable text. Rendering that
		// as a one-column "table" would be honest about the bytes but
		// dishonest about the intent: this is where the distinction is made,
		// once, rather than downstream where every caller would have to
		// repeat it.
		return nil, fmt.Errorf("%w: no delimiter found, not tabular data", ErrUnsupported)
	}

	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = delimiter
	// A hostile or simply irregular file's ragged rows and stray quotes (a 50"
	// screen) are a data fact to show, not a parse error.
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	reader.ReuseRecord = true

	var book workbook
	book.add("", func(grid *sheetGrid) error { return readCSV(reader, grid) })
	return book.pages()
}

func readCSV(reader *csv.Reader, grid *sheetGrid) error {
	for number := 1; ; number++ {
		record, err := reader.Read()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%w: CSV could not be parsed", ErrRender)
		}
		var row []string
		for i, cell := range record {
			row = grid.place(row, i+1, cell)
		}
		// Stop reading entirely rather than scanning the rest of the file just to
		// count it — the row cap is a cost ceiling, and counting every row past it
		// would defeat that.
		if more, err := grid.add(number, row); !more {
			return err
		}
	}
}

// sniffLines is how many lines have to agree on a delimiter.
const sniffLines = 10

// sniffDelimiter picks the delimiter from the first lines. The comma is also the
// decimal separator and plain punctuation, so any other candidate that splits
// every one of those lines alike wins over it: "1,5;2,5" has two columns.
// Otherwise it is whichever appears most often in the first line.
//
// The second return matters as much as the first: net/http.DetectContentType
// sniffs any readable text — including ordinary prose with no delimiter at all —
// as text/plain, the same coarse type real CSV bytes produce (see
// domain.previewableMIMEs' own comment), so this is the one place in the pipeline
// that can tell "genuinely delimited data" from "a plain text file that merely
// isn't binary".
func sniffDelimiter(data []byte) (delimiter rune, structured bool) {
	lines := firstNonEmptyLines(data, sniffLines)
	if len(lines) == 0 {
		return ',', false
	}
	for _, candidate := range []rune{'\t', ';', '|'} {
		if splitsAlike(lines, candidate) {
			return candidate, true
		}
	}
	best, bestCount := ',', 0
	for _, candidate := range []rune{',', ';', '\t', '|'} {
		if count := countOutsideQuotes(lines[0], candidate); count > bestCount {
			best, bestCount = candidate, count
		}
	}
	return best, bestCount > 0
}

func splitsAlike(lines []string, delimiter rune) bool {
	want := countOutsideQuotes(lines[0], delimiter)
	for _, line := range lines[1:] {
		if countOutsideQuotes(line, delimiter) != want {
			return false
		}
	}
	return want > 0
}

func firstNonEmptyLines(data []byte, count int) []string {
	var lines []string
	for line := range bytes.Lines(data) {
		if text := strings.TrimRight(string(line), "\r\n"); strings.TrimSpace(text) != "" {
			lines = append(lines, text)
		}
		if len(lines) == count {
			break
		}
	}
	return lines
}

func countOutsideQuotes(line string, delimiter rune) int {
	count := 0
	inQuotes := false
	for _, r := range line {
		switch {
		case r == '"':
			inQuotes = !inQuotes
		case r == delimiter && !inQuotes:
			count++
		}
	}
	return count
}
