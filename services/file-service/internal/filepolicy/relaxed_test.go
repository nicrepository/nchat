package filepolicy

import (
	"archive/zip"
	"bytes"
	"io"
	"strings"
	"testing"
)

// Everyday Office content that the first policy refused (#1244 follow-up):
// fields, web links and parts Office writes on its own. Each relaxation keeps
// its dangerous neighbour refused.

const (
	wordNS    = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
	relTypeNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
)

func docxPackage(t testing.TB, body, rels, types string, extra ...zipEntry) []byte {
	t.Helper()
	ct := `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
		types + `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
	root := `<Relationships xmlns="` + packageRelsNS + `"><Relationship Id="rMain" Type="` + relTypeNS + `/officeDocument" Target="word/document.xml"/></Relationships>`
	doc := `<w:document xmlns:w="` + wordNS + `" xmlns:r="` + relTypeNS + `"><w:body>` + body + `<w:sectPr/></w:body></w:document>`
	entries := []zipEntry{{"[Content_Types].xml", ct, 0}, {"_rels/.rels", root, 0}, {"word/document.xml", doc, 0}}
	if rels != "" {
		entries = append(entries, zipEntry{"word/_rels/document.xml.rels", `<Relationships xmlns="` + packageRelsNS + `">` + rels + `</Relationships>`, 0})
	}
	return archiveFixture(t, append(entries, extra...))
}

func field(instr ...string) string {
	s := `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>`
	for _, part := range instr {
		s += `<w:r><w:instrText xml:space="preserve">` + part + `</w:instrText></w:r>`
	}
	return s + `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
}

func TestWordFieldsAllowedUnlessTheyFetchOrExecute(t *testing.T) {
	nested := `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>QUOTE "DDEAUTO"</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:instrText> c:\\x</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
	for _, tc := range []struct {
		name, body string
		allow      bool
	}{
		{"page number", field(" PAGE "), true},
		{"table of contents", field(` TOC \o "1-3" \h \z \u `), true},
		{"hyperlink field with link in the URL", field(` HYPERLINK "https://example.test/link" `), true},
		{"simple field", `<w:p><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>`, true},
		{"nested condition", `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> IF </w:instrText></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:instrText> = 1 "a" "b" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`, true},
		{"dde", field(` DDEAUTO c:\\windows\\system32\\cmd.exe "/k calc" `), false},
		{"dde split across runs", field(" DD", "EAUTO c:\\\\x"), false},
		{"lowercase dde", field(" dde c:\\\\x "), false},
		{"include picture", field(` INCLUDEPICTURE "https://example.test/p.png" `), false},
		{"include text", field(` INCLUDETEXT "c:\\secret.txt" `), false},
		{"link", field(` LINK Excel.Sheet.8 "c:\\a.xls" "" \a `), false},
		{"macro button", field(` MACROBUTTON AutoOpen x `), false},
		{"simple include picture", `<w:p><w:fldSimple w:instr="INCLUDEPICTURE https://example.test/p.png"><w:r><w:t>x</w:t></w:r></w:fldSimple></w:p>`, false},
		{"field type built by a nested field", nested, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "report.docx", "", docxPackage(t, tc.body, "", ""), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s, want allow=%v", r.Decision, r.Code, tc.allow)
			}
		})
	}
}

func TestOfficeWebLinksAllowedOnlyAsClickableHyperlinks(t *testing.T) {
	link := func(typ, target string) string {
		return `<Relationship Id="rL" Type="` + relTypeNS + `/` + typ + `" Target="` + target + `" TargetMode="External"/>`
	}
	body := `<w:p><w:hyperlink r:id="rL"><w:r><w:t>site</w:t></w:r></w:hyperlink></w:p>`
	for _, tc := range []struct {
		name, rels string
		allow      bool
	}{
		{"https", link("hyperlink", "https://example.test/a?b=1#c"), true},
		{"http", link("hyperlink", "http://example.test/"), true},
		{"mailto", link("hyperlink", "mailto:ops@example.test"), true},
		{"javascript", link("hyperlink", "javascript:alert(1)"), false},
		{"file", link("hyperlink", "file:///etc/passwd"), false},
		{"unc path", link("hyperlink", `\\host\share\x`), false},
		{"http without host", link("hyperlink", "http:example"), false},
		{"relative external", link("hyperlink", "word/document.xml"), false},
		{"external image is fetched on open", link("image", "https://example.test/p.png"), false},
		{"external template", link("attachedTemplate", "https://example.test/t.dotm"), false},
		{"external frame", link("frame", "https://example.test/f"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "report.docx", "", docxPackage(t, body, tc.rels, ""), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s, want allow=%v", r.Decision, r.Code, tc.allow)
			}
		})
	}
}

func TestOfficeSelfWrittenPartsAllowed(t *testing.T) {
	emf := "\x01\x00\x00\x00" + "\x6c\x00\x00\x00" + string(make([]byte, 32)) + " EMF" + string(make([]byte, 64))
	svg := func(s string) string {
		return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` + s + `</svg>`
	}
	for _, tc := range []struct {
		name, part, ext, contentType, data string
		allow                              bool
	}{
		{"emf picture", "word/media/image1.emf", "emf", "image/x-emf", emf, true},
		{"wmf picture", "word/media/image2.wmf", "wmf", "image/x-wmf", "\xd7\xcd\xc6\x9a" + string(make([]byte, 64)), true},
		{"printer settings", "word/printerSettings/printerSettings1.bin", "bin", "application/vnd.openxmlformats-officedocument.wordprocessingml.printerSettings", string(make([]byte, 128)), true},
		{"embedded font", "word/fonts/font1.odttf", "odttf", "application/vnd.openxmlformats-officedocument.obfuscatedFont", string(make([]byte, 128)), true},
		{"passive svg icon", "word/media/image3.svg", "svg", "image/svg+xml", svg(`<path d="M0 0h10v10z"/>`), true},
		{"binary outside printer settings", "word/media/blob.bin", "bin", "application/octet-stream", string(make([]byte, 128)), false},
		{"font outside fonts", "word/media/font1.odttf", "odttf", "application/vnd.openxmlformats-officedocument.obfuscatedFont", string(make([]byte, 128)), false},
		{"svg script", "word/media/image4.svg", "svg", "image/svg+xml", svg(`<script>alert(1)</script>`), false},
		{"svg event handler", "word/media/image5.svg", "svg", "image/svg+xml", svg(`<rect onload="x()"/>`), false},
		{"svg external reference", "word/media/image6.svg", "svg", "image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://example.test/p.png"/></svg>`, false},
		{"svg foreign object", "word/media/image7.svg", "svg", "image/svg+xml", svg(`<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>`), false},
		{"svg doctype", "word/media/image8.svg", "svg", "image/svg+xml", `<!DOCTYPE svg [<!ENTITY x "y">]>` + svg(""), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			types := `<Default Extension="` + tc.ext + `" ContentType="` + tc.contentType + `"/>`
			b := docxPackage(t, `<w:p/>`, "", types, zipEntry{tc.part, tc.data, 0})
			r := inspectFixture(t, "report.docx", "", b, allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s, want allow=%v", r.Decision, r.Code, tc.allow)
			}
		})
	}
}

func TestHardeningOfRelaxedOfficeRules(t *testing.T) {
	link := `<Relationship Id="rL" Type="` + relTypeNS + `/hyperlink" Target="https://example.test/p.png" TargetMode="External"/>`
	pic := `<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:link="rL"/></w:drawing></w:r></w:p>`
	if r := inspectFixture(t, "report.docx", "", docxPackage(t, pic, link, ""), allProfiles); r.Decision == Allow {
		t.Fatal("hyperlink relationship reused as an external picture admitted")
	}
	foreignType := `<Relationship Id="rL" Type="https://schemas.test/hyperlink" Target="https://example.test/" TargetMode="External"/>`
	if r := inspectFixture(t, "report.docx", "", docxPackage(t, `<w:p/>`, foreignType, ""), allProfiles); r.Decision == Allow {
		t.Fatal("hyperlink type outside the Office namespace admitted")
	}
	for _, tc := range []struct {
		name, body string
		allow      bool
	}{
		{"unknown field type", field(" FOO bar "), false},
		{"embed field", field(" EMBED Excel.Sheet.12 "), false},
		{"print field", field(` PRINT "%!PS" `), false},
		{"formula field", field(" =SUM(ABOVE) "), true},
		{"field type ended by a quote", field(`HYPERLINK"https://example.test/"`), true},
		{"field type glued to a switch", field(`INCLUDEPICTURE\d "https://example.test/p.png"`), false},
		{"quoted field type", field(`"DDEAUTO" c:\\x`), false},
		{"field starting with a switch", field(`\* MERGEFORMAT`), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "report.docx", "", docxPackage(t, tc.body, "", ""), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s, want allow=%v", r.Decision, r.Code, tc.allow)
			}
		})
	}
	types := `<Default Extension="svg" ContentType="image/svg+xml"/>`
	for _, tc := range []struct {
		name, svg string
		allow     bool
	}{
		{"local gradient", `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(#g)"/></svg>`, true},
		{"style attribute", `<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:red"/></svg>`, false},
		{"entity-encoded external url", `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="&#117;rl(https://example.test/x)"/></svg>`, false},
		{"css escape in a value", `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="u\72l(https://example.test/x)"/></svg>`, false},
		{"external css url", `<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url( 'https://example.test/x')"/></svg>`, false},
		{"style element url", `<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(http://example.test/x)}</style></svg>`, false},
		{"css import", `<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://example.test/a.css";</style></svg>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := docxPackage(t, `<w:p/>`, "", types, zipEntry{"word/media/icon.svg", tc.svg, 0})
			if r := inspectFixture(t, "report.docx", "", b, allProfiles); (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s, want allow=%v", r.Decision, r.Code, tc.allow)
			}
		})
	}
}

func TestExternalLinkIdsCannotBeReusedAnyhow(t *testing.T) {
	link := `<Relationship Id="rL" Type="` + relTypeNS + `/hyperlink" Target="https://example.test/p.png" TargetMode="External"/>`
	vml := `<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:imagedata xmlns:o="urn:schemas-microsoft-com:office:office" o:relid="rL"/></v:shape></w:pict></w:r></w:p>`
	if r := inspectFixture(t, "report.docx", "", docxPackage(t, vml, link, ""), allProfiles); r.Decision == Allow {
		t.Fatal("hyperlink Id reused through VML o:relid admitted")
	}
	wrongNS := `<w:p><x:hyperlink xmlns:x="urn:other" r:id="rL"/></w:p>`
	if r := inspectFixture(t, "report.docx", "", docxPackage(t, wrongNS, link, ""), allProfiles); r.Decision == Allow {
		t.Fatal("hyperlink element outside the Office namespaces admitted")
	}
	pic := `<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:link="rL"/></w:drawing></w:r></w:p>`
	b := rewriteFixture(t, docxPackage(t, pic, link, ""), func(name, body string) string { return body })
	b = renamePart(t, b, "word/_rels/document.xml.rels", "word/_rels/Document.XML.rels")
	if r := inspectFixture(t, "report.docx", "", b, allProfiles); r.Decision == Allow {
		t.Fatal("case-variant relationship part hid a reused hyperlink Id")
	}
}

func renamePart(t testing.TB, b []byte, from, to string) []byte {
	t.Helper()
	r, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	var entries []zipEntry
	for _, f := range r.File {
		rd, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(rd)
		_ = rd.Close()
		if err != nil {
			t.Fatal(err)
		}
		name := f.Name
		if name == from {
			name = to
		}
		entries = append(entries, zipEntry{name, string(body), 0})
	}
	return archiveFixture(t, entries)
}

func TestRefusalDetailNamesTheRule(t *testing.T) {
	types := `<Default Extension="bin" ContentType="application/octet-stream"/>`
	b := docxPackage(t, `<w:p/>`, "", types, zipEntry{"word/media/blob.bin", string(make([]byte, 64)), 0})
	if r := inspectFixture(t, "report.docx", "", b, allProfiles); r.Detail != "opaque content: office part word/media/*.bin" {
		t.Fatalf("detail %q", r.Detail)
	}
	r := inspectFixture(t, "report.docx", "", docxPackage(t, field(" DDE x "), "", ""), allProfiles)
	if !strings.Contains(r.Detail, "field dde") {
		t.Fatalf("detail %q", r.Detail)
	}
	if r := inspectFixture(t, "report.docx", "", docxPackage(t, `<w:p/>`, "", ""), allProfiles); r.Detail != "" {
		t.Fatalf("allowed file carries detail %q", r.Detail)
	}
}

func TestOfficeCompressionLevelFlagsAndFonts(t *testing.T) {
	deflated := func(flags uint16, extra ...zipEntry) []byte {
		plain := docxPackage(t, `<w:p/>`, "", `<Default Extension="ttf" ContentType="application/x-font-ttf"/>`, extra...)
		r, err := zip.NewReader(bytes.NewReader(plain), int64(len(plain)))
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		w := zip.NewWriter(&b)
		for _, f := range r.File {
			rd, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(rd)
			_ = rd.Close()
			out, err := w.CreateHeader(&zip.FileHeader{Name: f.Name, Method: zip.Deflate, Flags: flags})
			if err != nil {
				t.Fatal(err)
			}
			_, _ = out.Write(body)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		return b.Bytes()
	}
	for _, tc := range []struct {
		name  string
		flags uint16
		allow bool
	}{
		{"office superfast deflate", 0x0006, true},
		{"maximum deflate", 0x0002, true},
		{"fast deflate", 0x0004, true},
		{"encrypted entry", 0x0001, false},
		{"strong encryption", 0x0040, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "report.docx", "", deflated(tc.flags), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s %q, want allow=%v", r.Decision, r.Code, r.Detail, tc.allow)
			}
		})
	}
	if r := inspectFixture(t, "report.docx", "", deflated(0x0006, zipEntry{"word/fonts/font1.ttf", string(make([]byte, 64)), 0}), allProfiles); r.Decision != Allow {
		t.Fatalf("embedded ttf font: %s/%s %q", r.Decision, r.Code, r.Detail)
	}
}

func TestFormulaRefusalNamesTheFunction(t *testing.T) {
	f := spreadsheetFormula{}
	f.text.WriteString(`SUM(A1:A2)+WEBSERVICE("https://example.test")`)
	if got := f.refusal(); got != "function webservice" {
		t.Fatalf("refusal %q", got)
	}
}

func TestSpreadsheetSharedAndArrayFormulas(t *testing.T) {
	sheet := func(cells string) []byte {
		return rewriteFixture(t, officeFixture(t, "xlsx"), func(name, body string) string {
			if name == "xl/worksheets/sheet1.xml" {
				return strings.Replace(body, `<c r="B2"><v>12</v></c>`, cells, 1)
			}
			return body
		})
	}
	for _, tc := range []struct {
		name, cells string
		allow       bool
	}{
		{"shared master and dependent", `<c r="B2"><f t="shared" ref="B2:B3" si="0">A2*2</f><v>24</v></c><c r="B3"><f t="shared" si="0"/><v>0</v></c>`, true},
		{"array formula", `<c r="B2"><f t="array" ref="B2:B3">SUM(A2:A3*2)</f><v>1</v></c>`, true},
		{"shared master calling an external function", `<c r="B2"><f t="shared" ref="B2:B3" si="0">WEBSERVICE("https://example.test")</f></c>`, false},
		{"data table", `<c r="B2"><f t="dataTable" ref="B2:B3" dt2D="1" r1="A1" r2="A2"/></c>`, false},
		{"shared without index", `<c r="B2"><f t="shared" ref="B2:B3">A2</f></c>`, false},
		{"array without range", `<c r="B2"><f t="array">A2</f></c>`, false},
		{"malformed range", `<c r="B2"><f t="array" ref="B2:'x'!C3">A2</f></c>`, false},
		{"dependent with external text", `<c r="B3"><f t="shared" si="0">WEBSERVICE("https://example.test")</f></c>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "costs.xlsx", "", sheet(tc.cells), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s %q, want allow=%v", r.Decision, r.Code, r.Detail, tc.allow)
			}
		})
	}
}

func TestOfficeProcessingInstructions(t *testing.T) {
	for _, tc := range []struct {
		name, xml string
		allow     bool
	}{
		{"sharepoint content type", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><?mso-contentType ?><FormTemplates xmlns="urn:x"/>`, true},
		{"office application marker", `<?mso-application progid="Word.Document"?><x/>`, true},
		{"stylesheet", `<?xml-stylesheet href="https://example.test/a.xsl"?><x/>`, false},
		{"mso instruction inside the root", `<x><?mso-contentType ?></x>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := docxPackage(t, `<w:p/>`, "", "", zipEntry{"customXml/item1.xml", tc.xml, 0})
			r := inspectFixture(t, "report.docx", "", b, allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s %q, want allow=%v", r.Decision, r.Code, r.Detail, tc.allow)
			}
		})
	}
}

func TestChartDataWorkbooksInspectedAsPackages(t *testing.T) {
	xlsx := string(officeFixture(t, "xlsx"))
	macroXLSX := string(rewriteFixture(t, officeFixture(t, "xlsx"), func(name, body string) string {
		if name == "[Content_Types].xml" {
			return strings.Replace(body, "spreadsheetml.sheet.main+xml", "sheet.macroEnabled.main+xml", 1)
		}
		return body
	}))
	chart := `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="` + relTypeNS + `"><c:externalData r:id="rData"/></c:chartSpace>`
	chartRels := func(target string) string {
		return `<Relationships xmlns="` + packageRelsNS + `"><Relationship Id="rData" Type="` + relTypeNS + `/package" Target="` + target + `"/></Relationships>`
	}
	types := `<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/><Default Extension="docx" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"/>`
	pkg := func(target, part, body string) []byte {
		return docxPackage(t, `<w:p/>`, "", types,
			zipEntry{"word/charts/chart1.xml", chart, 0},
			zipEntry{"word/charts/_rels/chart1.xml.rels", chartRels(target), 0},
			zipEntry{part, body, 0})
	}
	nested := string(docxPackage(t, `<w:p/>`, "", types, zipEntry{"word/embeddings/inner.xlsx", xlsx, 0}))
	for _, tc := range []struct {
		name, target, part, body string
		allow                    bool
	}{
		{"chart data workbook", "../embeddings/Microsoft_Excel_Worksheet.xlsx", "word/embeddings/Microsoft_Excel_Worksheet.xlsx", xlsx, true},
		{"macro-enabled workbook", "../embeddings/book.xlsm", "word/embeddings/book.xlsm", xlsx, false},
		{"workbook declaring macros", "../embeddings/book.xlsx", "word/embeddings/book.xlsx", macroXLSX, false},
		{"embedded document with embeddings", "../embeddings/doc.docx", "word/embeddings/doc.docx", nested, false},
		{"package relationship outside embeddings", "../media/book.xlsx", "word/media/book.xlsx", xlsx, false},
		{"ole object", "../embeddings/oleObject1.bin", "word/embeddings/oleObject1.bin", "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "report.docx", "", pkg(tc.target, tc.part, tc.body), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s %q, want allow=%v", r.Decision, r.Code, r.Detail, tc.allow)
			}
		})
	}
}

func TestOfficeTrashAndVMLParts(t *testing.T) {
	vml := func(attrs string) string {
		return `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shape id="_x0000_s1025" type="#_x0000_t202"` + attrs + `><v:fill color2="#ffffe1"/><x:ClientData ObjectType="Note"><x:Row>1</x:Row></x:ClientData></v:shape></xml>`
	}
	for _, tc := range []struct {
		name, part, ext, contentType, body string
		allow                              bool
	}{
		{"discarded part", "[trash]/0001.dat", "dat", "application/octet-stream", string(make([]byte, 64)), true},
		{"dat outside trash", "word/media/0001.dat", "dat", "application/octet-stream", string(make([]byte, 64)), false},
		{"comment drawing", "word/drawings/vmlDrawing1.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", vml(""), true},
		{"drawing with an event handler", "word/drawings/vmlDrawing2.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", vml(` onclick="x()"`), false},
		{"drawing fetching an image", "word/drawings/vmlDrawing3.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", `<xml xmlns:v="urn:schemas-microsoft-com:vml"><v:shape><v:imagedata src="\\\\host\\share\\x.png"/></v:shape></xml>`, false},
		{"unc path in an attribute", "word/drawings/vmlDrawing4.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", vml(` alt="\\\\host\\share"`), false},
		{"css behavior", "word/drawings/vmlDrawing5.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", vml(` style="behavior:url(#default#VML)"`), false},
		{"form control with a macro", "word/drawings/vmlDrawing6.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shape><x:ClientData ObjectType="Button"><x:FmlaMacro>Macro1</x:FmlaMacro></x:ClientData></v:shape></xml>`, false},
		{"link formula in a note", "word/drawings/vmlDrawing7.vml", "vml", "application/vnd.openxmlformats-officedocument.vmlDrawing", `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shape><x:ClientData ObjectType="Note"><x:FmlaLink>[1]Sheet1!A1</x:FmlaLink></x:ClientData></v:shape></xml>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			types := `<Default Extension="` + tc.ext + `" ContentType="` + tc.contentType + `"/>`
			r := inspectFixture(t, "report.docx", "", docxPackage(t, `<w:p/>`, "", types, zipEntry{tc.part, tc.body, 0}), allProfiles)
			if (r.Decision == Allow) != tc.allow {
				t.Fatalf("got %s/%s %q, want allow=%v", r.Decision, r.Code, r.Detail, tc.allow)
			}
		})
	}
}
