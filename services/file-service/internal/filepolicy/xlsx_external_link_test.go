package filepolicy

import (
	"strings"
	"testing"
)

// A workbook whose formulas read another workbook, written the way Excel writes
// it: an externalReference in the workbook, an externalLink part holding the
// other book's cached values, and an External externalLinkPath naming it.
func externalLinkWorkbook(t testing.TB, linkBody, target string, extraRels ...string) []byte {
	t.Helper()
	const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
	original := mustReadCorpus(t, "document.xlsx")
	b := rewriteFixture(t, original, func(name, body string) string {
		switch name {
		case "xl/workbook.xml":
			return strings.Replace(body, "</sheets>", `</sheets><externalReferences><externalReference r:id="rExt1"/></externalReferences>`, 1)
		case "xl/_rels/workbook.xml.rels":
			return strings.Replace(body, "</Relationships>", `<Relationship Id="rExt1" Type="`+rel+`/externalLink" Target="externalLinks/externalLink1.xml"/></Relationships>`, 1)
		case "[Content_Types].xml":
			return strings.Replace(body, "</Types>", `<Override PartName="/xl/externalLinks/externalLink1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml"/></Types>`, 1)
		case "xl/worksheets/sheet1.xml":
			return strings.Replace(body, `<c r="B2"><v>12</v></c>`, `<c r="B2"><f>[1]Plan1!A1</f><v>12</v></c>`, 1)
		}
		return body
	})
	b = addZIPPart(t, b, "xl/externalLinks/externalLink1.xml", []byte(`<externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="`+rel+`">`+linkBody+`</externalLink>`))
	return addZIPPart(t, b, "xl/externalLinks/_rels/externalLink1.xml.rels", []byte(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="`+rel+`/externalLinkPath" Target="`+target+`" TargetMode="External"/>`+strings.Join(extraRels, "")+`</Relationships>`))
}

const cachedBook = `<externalBook r:id="rId1"><sheetNames><sheetName val="Plan1"/></sheetNames><definedNames><definedName name="Total" refersTo="=Plan1!$A$1"/></definedNames><sheetDataSet><sheetData sheetId="0"><row r="1"><cell r="A1"><v>12</v></cell></row></sheetData></sheetDataSet></externalBook>`

func TestXLSXExternalWorkbookLinks(t *testing.T) {
	for _, target := range []string{
		"Pasta1.xlsx",
		"../Estimativas/Apps_Fiori_esforco.xlsx",
		"file:///C:\\Users\\ana\\Documents\\Apps_Fiori.xlsx",
		"file:///C:/Users/ana/Documents/Apps_Fiori.xlsx",
		"/C:/Users/ana/Documents/Apps_Fiori.xlsx",
		"C:\\Users\\ana\\Documents\\Apps_Fiori.xlsx",
		"https://empresa.sharepoint.com/sites/Fiori/Shared%20Documents/Apps.xlsx",
	} {
		t.Run("admitted "+target, func(t *testing.T) {
			if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, cachedBook, target), allProfiles); r.Decision != Allow {
				t.Fatalf("%s: %s/%s %q", target, r.Decision, r.Code, r.Detail)
			}
		})
	}
	for _, target := range []string{
		"\\\\fileserver\\share\\Apps.xlsx",
		"//fileserver/share/Apps.xlsx",
		"file://fileserver/share/Apps.xlsx",
		"file:////fileserver/share/Apps.xlsx",
		"file:///\\\\fileserver\\share\\Apps.xlsx",
		"http://intranet/Apps.xlsx",
		"smb://fileserver/Apps.xlsx",
		"ftp://host/Apps.xlsx",
		"javascript:alert(1)",
		"mhtml:file://C:/x.mht!x",
		"",
		" Pasta1.xlsx",
		"Pasta1.xlsx ",
		`\server\share\Apps.xlsx`,
		`\\?\UNC\server\share\Apps.xlsx`,
		"%5c%5cserver%5cApps.xlsx",
		"file:///C:%5cApps.xlsx",
		"C:%2fApps.xlsx",
		`/\server/share/Apps.xlsx`,
		"https://user:pw@empresa.sharepoint.com/Apps.xlsx",
	} {
		t.Run("refused "+target, func(t *testing.T) {
			if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, cachedBook, target), allProfiles); r.Decision == Allow {
				t.Fatalf("network or opaque target %q admitted", target)
			}
		})
	}
	for label, body := range map[string]string{
		"dde":  `<ddeLink ddeService="cmd" ddeTopic="/c calc"><ddeItems><ddeItem name="A"/></ddeItems></ddeLink>`,
		"ole":  `<oleLink r:id="rId1" progId="Package"><oleItems><oleItem name="x"/></oleItems></oleLink>`,
		"both": cachedBook + `<ddeLink ddeService="cmd" ddeTopic="x"/>`,
	} {
		t.Run("refused "+label, func(t *testing.T) {
			if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, body, "Pasta1.xlsx"), allProfiles); r.Decision == Allow {
				t.Fatalf("%s link admitted", label)
			}
		})
	}
}

func TestXLSXExternalLinkPartCannotBorrowOtherRelationships(t *testing.T) {
	const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
	hyperlink := `<Relationship Id="rId2" Type="` + rel + `/hyperlink" Target="https://example.com/" TargetMode="External"/>`
	if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, cachedBook, "Pasta1.xlsx", hyperlink), allProfiles); r.Decision == Allow {
		t.Fatal("hyperlink relationship admitted in an external link part")
	}
	otherBook := strings.Replace(cachedBook, `r:id="rId1"`, `r:id="rId9"`, 1)
	if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, otherBook, "Pasta1.xlsx"), allProfiles); r.Decision == Allow {
		t.Fatal("externalBook pointing at a relationship that is not its externalLinkPath admitted")
	}
	noBook := strings.Replace(cachedBook, ` r:id="rId1"`, "", 1)
	if r := inspectFixture(t, "fiori.xlsx", "", externalLinkWorkbook(t, noBook, "Pasta1.xlsx"), allProfiles); r.Decision == Allow {
		t.Fatal("externalBook without a relationship admitted")
	}
}
