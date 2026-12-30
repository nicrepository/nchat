package preview_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/preview"
)

type textLayerRun struct {
	Text   string `json:"t"`
	Box    [4]int `json:"b"`
	Joined bool   `json:"j"`
}

type textLayerDocument struct {
	Version     int                `json:"version"`
	SourcePages int                `json:"sourcePages"`
	Pages       [][][]textLayerRun `json:"pages"`
}

// textPDF builds a document whose pages draw the given content streams over a
// 200x100 page, with Helvetica as /F1. pageExtra is added to every page.
func textPDF(pageExtra string, contents ...string) []byte {
	kids := make([]string, len(contents))
	objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", "",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"}
	for i, content := range contents {
		page := len(objects) + 1
		kids[i] = strconv.Itoa(page) + " 0 R"
		objects = append(objects,
			fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] %s /Contents %d 0 R"+
				" /Resources << /Font << /F1 3 0 R >> >> >>", pageExtra, page+1),
			fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(content), content))
	}
	objects[1] = fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(kids, " "), len(contents))
	return assemblePDF(objects)
}

func drawText(x, y int, text string) string {
	return fmt.Sprintf("BT /F1 10 Tf %d %d Td (%s) Tj ET\n", x, y, text)
}

func renderText(t *testing.T, ctx context.Context, pdf []byte) (preview.Document, textLayerDocument) {
	t.Helper()
	document, err := preview.New().RenderDocument(ctx, "application/pdf", "report.pdf", bytes.NewReader(pdf))
	if err != nil {
		t.Fatalf("RenderDocument: %v", err)
	}
	var layer textLayerDocument
	if document.TextLayer != nil {
		if err := json.Unmarshal(document.TextLayer, &layer); err != nil {
			t.Fatalf("text layer is not JSON: %v", err)
		}
	}
	return document, layer
}

func pageText(lines [][]textLayerRun) string {
	rendered := make([]string, len(lines))
	for i, line := range lines {
		words := make([]string, len(line))
		for j, run := range line {
			words[j] = run.Text
		}
		rendered[i] = strings.Join(words, "|")
	}
	return strings.Join(rendered, "\n")
}

func assertBoxNear(t *testing.T, got [4]int, left, top int) {
	t.Helper()
	const tolerance = 300
	if abs(got[0]-left) > tolerance || abs(got[1]-top) > tolerance {
		t.Fatalf("box starts at %d,%d, want about %d,%d", got[0], got[1], left, top)
	}
	if got[2] <= 0 || got[3] <= 0 {
		t.Fatalf("box %v has no area", got)
	}
}

func abs(value int) int { return max(value, -value) }

func TestTextLayerPlacesEachLineOverItsPage(t *testing.T) {
	document, layer := renderText(t, context.Background(), textPDF("",
		drawText(20, 80, "Contrato de servico")+drawText(20, 40, "Segunda linha"),
		drawText(100, 10, "Pagina dois")))

	if len(document.Pages) != 2 || document.ContentType != domain.PreviewContentTypeJPEG {
		t.Fatalf("the text changed the pages: %d of %q", len(document.Pages), document.ContentType)
	}
	if layer.Version != 1 || layer.SourcePages != 2 || len(layer.Pages) != 2 {
		t.Fatalf("layer = version %d, %d source pages, %d pages", layer.Version, layer.SourcePages, len(layer.Pages))
	}
	if got := pageText(layer.Pages[0]); got != "Contrato de servico\nSegunda linha" {
		t.Fatalf("page 1 text = %q", got)
	}
	if got := pageText(layer.Pages[1]); got != "Pagina dois" {
		t.Fatalf("page 2 text = %q", got)
	}
	// 20/200 from the left; the 10-point glyphs of baseline 80/100 start near the
	// top 12% of the page.
	assertBoxNear(t, layer.Pages[0][0][0].Box, 1_000, 1_250)
	assertBoxNear(t, layer.Pages[1][0][0].Box, 5_000, 8_250)
}

// Pieces of one line that were drawn apart, as in a table, get a box each: one
// box over all of them would highlight the empty space between two columns.
func TestTextLayerSplitsALineDrawnInPieces(t *testing.T) {
	_, layer := renderText(t, context.Background(),
		textPDF("", drawText(10, 50, "Total geral")+drawText(150, 50, "42")))

	line := layer.Pages[0][0]
	if got := pageText(layer.Pages[0]); got != "Total|geral|42" {
		t.Fatalf("line = %q, want one run for each word", got)
	}
	if line[2].Box[0] < line[1].Box[0]+line[1].Box[2]+3_000 {
		t.Fatalf("the distant column is not where it was drawn: %v after %v", line[2].Box, line[1].Box)
	}
}

// A word divided between two lines is two boxes and still one word.
func TestTextLayerJoinsAHyphenatedWord(t *testing.T) {
	_, layer := renderText(t, context.Background(), textPDF("",
		"BT /F1 10 Tf 10 80 Td (no contra-) Tj 0 -12 Td (to guarda-chuva) Tj ET"))

	line := layer.Pages[0][0]
	if got := pageText(layer.Pages[0]); got != "no|contra|to|guarda-chuva" {
		t.Fatalf("line = %q", got)
	}
	for i, want := range []bool{false, false, true, false} {
		if line[i].Joined != want {
			t.Fatalf("run %q joined = %v", line[i].Text, line[i].Joined)
		}
	}
	if line[2].Box[1] <= line[1].Box[1]+line[1].Box[3] {
		t.Fatalf("the two halves share a box: %v and %v", line[1].Box, line[2].Box)
	}
}

// PDFium maps the rotation, so the box is where the reader sees the text and not
// where the file declares it.
func TestTextLayerFollowsARotatedPage(t *testing.T) {
	_, layer := renderText(t, context.Background(), textPDF("/Rotate 90", drawText(20, 80, "Girado")))

	box := layer.Pages[0][0][0].Box
	if box[3] <= box[2] {
		t.Fatalf("box %v is not vertical on a page turned by 90 degrees", box)
	}
	assertBoxNear(t, box, 7_750, 1_000)
}

func TestTextLayerIsEmptyForAScannedDocument(t *testing.T) {
	_, layer := renderText(t, context.Background(), singlePagePDF())
	if layer.SourcePages != 1 || len(layer.Pages) != 1 || len(layer.Pages[0]) != 0 {
		t.Fatalf("a page without text produced %+v", layer)
	}
}

// The document has more pages than are rendered; the layer says how many, so the
// viewer can tell that the search does not reach them.
func TestTextLayerReportsThePagesBeyondThePreview(t *testing.T) {
	contents := make([]string, domain.MaxPreviewPDFPages+3)
	for i := range contents {
		contents[i] = drawText(20, 50, "p"+strconv.Itoa(i+1))
	}
	document, layer := renderText(t, context.Background(), textPDF("", contents...))
	if len(layer.Pages) != len(document.Pages) || layer.SourcePages != len(contents) {
		t.Fatalf("%d text pages for %d rendered of %d", len(layer.Pages), len(document.Pages), layer.SourcePages)
	}
}

// A page with an absurd amount of text costs its text and nothing else.
func TestTextLayerSkipsAnUnreadablyDensePage(t *testing.T) {
	var dense strings.Builder
	for line := range 90 {
		fmt.Fprintf(&dense, "BT /F1 1 Tf 0 %d Td (%s) Tj ET\n", line+5, strings.Repeat("ab ", 80))
	}
	pages, err := preview.ReadTextPages(context.Background(),
		textPDF("", dense.String(), drawText(20, 50, "depois")), 2)
	if err != nil || len(pages) != 2 {
		t.Fatalf("%d text pages, want 2: %v", len(pages), err)
	}
	var after [][]textLayerRun
	if err := json.Unmarshal(pages[1], &after); err != nil {
		t.Fatal(err)
	}
	if string(pages[0]) != "[]" || pageText(after) != "depois" {
		t.Fatalf("text = %.80s then %q", pages[0], pageText(after))
	}
}

// Markup in a document is text like any other: it is stored as data in JSON.
func TestTextLayerKeepsMarkupAsText(t *testing.T) {
	document, layer := renderText(t, context.Background(),
		textPDF("", drawText(10, 50, "<script>alert\\(1\\)</script>")))
	if got := pageText(layer.Pages[0]); got != "<script>alert(1)</script>" {
		t.Fatalf("text = %q", got)
	}
	if bytes.Contains(document.TextLayer, []byte("<script>")) {
		t.Fatal("markup is not escaped in the stored document")
	}
}

// With little of the job's deadline left, storing the pages comes first.
func TestTextLayerIsGivenUpToSaveThePages(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second)
	defer cancel()
	document, _ := renderText(t, ctx, textPDF("", drawText(20, 50, "texto")))
	if len(document.Pages) != 1 || document.TextLayer != nil {
		t.Fatalf("%d pages and a text layer of %d bytes", len(document.Pages), len(document.TextLayer))
	}
}
