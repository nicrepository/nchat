package preview

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/references"
	"github.com/klippa-app/go-pdfium/requests"
)

// The text layer is what makes a page that is served as an image selectable and
// searchable (issue #1208). It is extracted here, by the same sandboxed parser
// that rasterised the page, so the browser still never receives the document.
//
// It is strictly less important than the pages: it runs after them, in a sandbox
// of its own with a deadline of its own, and any failure only means a document
// without search. A hostile text page can therefore spend this budget and
// nothing else.
const (
	// textLayerVersion is the shape of the document below.
	textLayerVersion = 1
	// textLayerScale is the unit of every box: ten-thousandths of the page, so a
	// box is right at any zoom and needs no page size.
	textLayerScale = 10_000
	// textLayerBudget bounds the extraction, and textLayerReserve is what it must
	// leave of the job's deadline for encrypting and storing the pages.
	textLayerBudget  = 10 * time.Second
	textLayerReserve = 15 * time.Second
	// maxTextPageChars skips a page no person could read: a dense A4 page holds
	// about seven thousand characters.
	maxTextPageChars = 20_000
	// maxTextLayerBytes bounds the stored document.
	maxTextLayerBytes = 4 << 20
)

// textLayer is the stored document: for each page, its lines; for each line, its
// runs. Text only, never markup, and never a link or an action of the document.
type textLayer struct {
	Version int `json:"version"`
	// SourcePages is how many pages the document really has, which may be more
	// than were rendered: the viewer says so instead of answering "no results".
	SourcePages int `json:"sourcePages"`
	// Pages has one entry per page read, in order. It is shorter than the preview
	// when the budget ended first.
	Pages []json.RawMessage `json:"pages"`
}

type textLine []textRun

// textRun is a stretch of text drawn in one straight box: a whole line when the
// document drew it at once, otherwise a word.
type textRun struct {
	Text string `json:"t"`
	// Box is left, top, width and height in textLayerScale units.
	Box [4]int `json:"b"`
	// Joined marks the rest of a word that was hyphenated at the end of a line:
	// it continues the previous run, with no space between the two.
	Joined bool `json:"j,omitempty"`
}

// wordBreak is what PDFium leaves in place of a hyphen that only divides a word
// between two lines.
const wordBreak = '\u0002'

// extractPDFText reads the text of the first pageCount pages. It returns nil when
// there was no time for it or the document could not be read, a parser that
// panics on it included: the pages already exist and must not be lost to this.
func extractPDFText(ctx context.Context, data []byte, pageCount int) (encoded []byte) {
	defer func() {
		if recover() != nil {
			encoded = nil
		}
	}()
	budget := textLayerTime(ctx)
	if budget <= 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	layer := textLayer{Version: textLayerVersion, Pages: []json.RawMessage{}}
	err := withPDFDocument(ctx, data, func(instance pdfium.Pdfium, document references.FPDF_DOCUMENT) error {
		total, err := renderablePageCount(instance, document)
		if err != nil {
			return err
		}
		layer.SourcePages = total
		layer.Pages = readTextPages(ctx, instance, document, min(total, pageCount))
		return nil
	})
	if err != nil || len(layer.Pages) == 0 {
		return nil
	}
	encoded, err = json.Marshal(layer)
	if err != nil {
		return nil
	}
	return encoded
}

// textLayerTime is how long the extraction may take without putting at risk the
// pages that are already rendered.
func textLayerTime(ctx context.Context) time.Duration {
	deadline, ok := ctx.Deadline()
	if !ok {
		return textLayerBudget
	}
	return min(textLayerBudget, time.Until(deadline)-textLayerReserve)
}

// readTextPages stops at the first page it cannot read, so an entry's position
// always is its page. What was read before that is kept.
func readTextPages(
	ctx context.Context, instance pdfium.Pdfium, document references.FPDF_DOCUMENT, count int,
) []json.RawMessage {
	pages := make([]json.RawMessage, 0, count)
	size := 0
	for index := range count {
		if ctx.Err() != nil {
			break
		}
		lines, err := readTextPage(instance, requests.Page{
			ByIndex: &requests.PageByIndex{Document: document, Index: index},
		})
		if err != nil {
			break
		}
		encoded, err := json.Marshal(lines)
		if err != nil {
			break
		}
		if size += len(encoded); size > maxTextLayerBytes {
			break
		}
		pages = append(pages, encoded)
	}
	return pages
}

func readTextPage(instance pdfium.Pdfium, page requests.Page) ([]textLine, error) {
	opened, err := instance.FPDFText_LoadPage(&requests.FPDFText_LoadPage{Page: page})
	if err != nil {
		return nil, fmt.Errorf("open text page: %w", err)
	}
	defer func() {
		_, _ = instance.FPDFText_ClosePage(&requests.FPDFText_ClosePage{TextPage: opened.TextPage})
	}()
	reader := textPageReader{instance: instance, page: page, text: opened.TextPage}
	if err := reader.readChars(); err != nil {
		return nil, err
	}
	return reader.lines()
}

// textPageReader reads one page. It addresses the text by character index, which
// costs one pass over the page; asking PDFium for the text inside each box
// instead costs the whole page again for every box.
type textPageReader struct {
	instance pdfium.Pdfium
	page     requests.Page
	text     references.FPDF_TEXTPAGE
	chars    []rune
}

func (r *textPageReader) readChars() error {
	counted, err := r.instance.FPDFText_CountChars(&requests.FPDFText_CountChars{TextPage: r.text})
	if err != nil {
		return fmt.Errorf("count characters: %w", err)
	}
	if counted.Count <= 0 || counted.Count > maxTextPageChars {
		return nil
	}
	r.chars = make([]rune, counted.Count)
	for index := range r.chars {
		char, err := r.instance.FPDFText_GetUnicode(&requests.FPDFText_GetUnicode{TextPage: r.text, Index: index})
		if err != nil {
			return fmt.Errorf("read character: %w", err)
		}
		r.chars[index] = rune(char.Unicode) //nolint:gosec // G115: validated by readableText.
	}
	return nil
}

func (r *textPageReader) lines() ([]textLine, error) {
	lines := []textLine{}
	for start := 0; start < len(r.chars); {
		end := r.next(start, isLineBreak)
		line, err := r.line(start, end)
		if err != nil {
			return nil, err
		}
		if len(line) > 0 {
			lines = append(lines, line)
		}
		start = end + 1
	}
	return lines, nil
}

// next is the first index from start on whose character matches, or the end.
func (r *textPageReader) next(start int, matches func(rune) bool) int {
	for start < len(r.chars) && !matches(r.chars[start]) {
		start++
	}
	return start
}

func isLineBreak(char rune) bool { return char == '\n' || char == '\r' }

// line is one run when the document drew the line at once. Otherwise the gaps
// between the pieces may be of any width (a table row), so each word gets its own
// box.
func (r *textPageReader) line(start, end int) (textLine, error) {
	boxes, err := r.countBoxes(start, end)
	if err != nil || boxes == 0 {
		return nil, err
	}
	if boxes == 1 {
		return r.appendRun(nil, start, end, false)
	}
	var line textLine
	for joined := false; start < end; {
		wordEnd := min(end, r.next(start, endsWord))
		if line, err = r.appendRun(line, start, wordEnd, joined); err != nil {
			return nil, err
		}
		joined = wordEnd < end && r.chars[wordEnd] == wordBreak
		start = wordEnd + 1
	}
	return line, nil
}

func endsWord(char rune) bool { return unicode.IsSpace(char) || char == wordBreak }

// countBoxes also selects the range the following boxes are read from.
func (r *textPageReader) countBoxes(start, end int) (int, error) {
	if end <= start {
		return 0, nil
	}
	counted, err := r.instance.FPDFText_CountRects(&requests.FPDFText_CountRects{
		TextPage: r.text, StartIndex: start, Count: end - start,
	})
	if err != nil {
		return 0, fmt.Errorf("count text boxes: %w", err)
	}
	return max(0, counted.Count), nil
}

func (r *textPageReader) appendRun(line textLine, start, end int, joined bool) (textLine, error) {
	text := readableText(r.chars[start:end])
	if text == "" {
		return line, nil
	}
	boxes, err := r.countBoxes(start, end)
	if err != nil {
		return nil, err
	}
	area := emptyArea()
	for index := range boxes {
		if err := r.extend(&area, index); err != nil {
			return nil, err
		}
	}
	box, visible := area.box()
	if !visible {
		return line, nil
	}
	return append(line, textRun{Text: text, Box: box, Joined: joined}), nil
}

// extend adds one box to the area. PDFium maps both corners, which is what makes
// a rotated or cropped page right.
func (r *textPageReader) extend(area *textArea, index int) error {
	rect, err := r.instance.FPDFText_GetRect(&requests.FPDFText_GetRect{TextPage: r.text, Index: index})
	if err != nil {
		return fmt.Errorf("read text box: %w", err)
	}
	for _, corner := range [2][2]float64{{rect.Left, rect.Top}, {rect.Right, rect.Bottom}} {
		point, err := r.instance.FPDF_PageToDevice(&requests.FPDF_PageToDevice{
			Page: r.page, SizeX: textLayerScale, SizeY: textLayerScale, PageX: corner[0], PageY: corner[1],
		})
		if err != nil {
			return fmt.Errorf("place text box: %w", err)
		}
		area.include(point.DeviceX, point.DeviceY)
	}
	return nil
}

type textArea struct{ left, top, right, bottom int }

func emptyArea() textArea {
	return textArea{left: textLayerScale, top: textLayerScale}
}

func (a *textArea) include(x, y int) {
	x, y = clampToPage(x), clampToPage(y)
	a.left, a.right = min(a.left, x), max(a.right, x)
	a.top, a.bottom = min(a.top, y), max(a.bottom, y)
}

func clampToPage(value int) int { return max(0, min(textLayerScale, value)) }

// box reports false for text outside the visible page.
func (a *textArea) box() ([4]int, bool) {
	width, height := a.right-a.left, a.bottom-a.top
	return [4]int{a.left, a.top, width, height}, width > 0 && height > 0
}

// readableText drops what has no glyph: PDFium marks characters it could not map
// with NUL, U+FFFE or a control code.
func readableText(chars []rune) string {
	var text strings.Builder
	for _, char := range chars {
		if utf8.ValidRune(char) && (unicode.IsPrint(char) || char == ' ') {
			text.WriteRune(char)
		} else if unicode.IsSpace(char) {
			text.WriteByte(' ')
		}
	}
	return strings.TrimSpace(text.String())
}
