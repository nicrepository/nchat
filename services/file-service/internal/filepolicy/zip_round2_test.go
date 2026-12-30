package filepolicy

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"io"
	"strconv"
	"testing"
	"time"
)

// Issue #1358: the second ZIP round — unknown text members judged by content,
// Office documents inside a ZIP, the Info-ZIP Unicode Path field and a deadline
// that grows with the member count.

func zipBytesOf(t testing.TB, entries map[string][]byte, order []string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, name := range order {
		e, err := w.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = e.Write(entries[name]); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestZIPRound2ManySmallTextMembersAdmitted(t *testing.T) {
	// Shaped like the reported docs.zip: hundreds of SAP class exports as text.
	entries, order := map[string][]byte{}, []string{}
	for i := range 300 {
		name := "classes/ZCL_CLASS_" + strconv.Itoa(i) + ".txt"
		entries[name] = pseudoRandomText(80 << 10)
		order = append(order, name)
	}
	b := zipBytesOf(t, entries, order)
	started := time.Now()
	if r := inspectFixture(t, "docs.zip", "application/zip", b, allProfiles); r.Decision != Allow {
		t.Fatalf("300 text members: %s/%s %q", r.Decision, r.Code, r.Detail)
	}
	if elapsed := time.Since(started); elapsed > zipInspectionTimeout(300*80<<10, 300) {
		t.Fatalf("inspection took %s, longer than its own deadline", elapsed)
	}
}

func TestZIPRound2UnknownMembersJudgedByContent(t *testing.T) {
	admitted := map[string]string{
		"src/zcl_sales.abap":        "CLASS zcl_sales DEFINITION PUBLIC.\n  PUBLIC SECTION.\nENDCLASS.\n",
		"src/main/resources/x.prop": "endpoint=/sap/opu/odata\ntimeout=30\n",
		"iflow/Integration.iflw":    "<?xml version=\"1.0\"?><bpmn2:definitions/>\n",
		".gitignore":                "node_modules/\ndist/\n",
		"Makefile":                  "build:\n\tgo build ./...\n",
	}
	for name, body := range admitted {
		t.Run(name, func(t *testing.T) {
			b := archiveFixture(t, []zipEntry{{name, body, 0}})
			if r := inspectFixture(t, "project.zip", "application/zip", b, allProfiles); r.Decision != Allow {
				t.Fatalf("%s: %s/%s %q", name, r.Decision, r.Code, r.Detail)
			}
		})
	}
	refused := map[string]string{
		"payload.bin":       "\x00\x01\x02\x03binary",
		"run.hta":           "<html><script>alert(1)</script></html>",
		"setup.reg":         "Windows Registry Editor Version 5.00\n",
		"tool.py":           "print('hello')\n",
		"start.url":         "[InternetShortcut]\nURL=file://host/share\n",
		"page.html":         "<p>hi</p>",
		"app.js":            "console.log(1)",
		"icon.svg":          "<svg/>",
		"script.unknown":    "#!/bin/sh\nrm -rf /\n",
		"inner/archive.zip": "PK\x03\x04container",
		// Restricted or unknown extensions stay opaque even with text content.
		"active.rtf":   "{\\rtf1{\\object\\objemb}}",
		"legacy.doc":   "plain words",
		"sheet.xls":    "a,b\n1,2\n",
		"config.yaml":  "key: value\n",
		"notes.xyz":    "plain words",
		"launcher.hta": "<html></html>",
		// Windows drops trailing dots and spaces: these land as .bat and .js.
		"run.bat.":          "echo hi",
		"run.bat ":          "echo hi",
		"x.js. .":           "alert(1)",
		"dir./note.txt":     "plain words",
		"pasta/desktop.ini": "[.ShellClassInfo]\nIconResource=icon.ico,0\n",
		"Desktop.INI":       "[.ShellClassInfo]\n",
	}
	for name, body := range refused {
		t.Run(name, func(t *testing.T) {
			b := archiveFixture(t, []zipEntry{{name, body, 0}})
			if r := inspectFixture(t, "project.zip", "application/zip", b, allProfiles); r.Decision == Allow {
				t.Fatalf("%s admitted", name)
			}
		})
	}
}

func TestZIPRound2NestedOfficeDocuments(t *testing.T) {
	for _, ext := range []string{"docx", "xlsx", "pptx", "odt", "rtf"} {
		t.Run(ext, func(t *testing.T) {
			doc := mustReadCorpus(t, "document."+ext)
			b := zipBytesOf(t, map[string][]byte{"evidencias/relatorio." + ext: doc}, []string{"evidencias/relatorio." + ext})
			if r := inspectFixture(t, "evidencias.zip", "application/zip", b, allProfiles); r.Decision != Allow {
				t.Fatalf("clean %s inside ZIP: %s/%s %q", ext, r.Decision, r.Code, r.Detail)
			}
		})
	}
	t.Run("macro part", func(t *testing.T) {
		doc := addZIPPart(t, mustReadCorpus(t, "document.docx"), "word/vbaProject.bin", []byte("macro"))
		b := zipBytesOf(t, map[string][]byte{"relatorio.docx": doc}, []string{"relatorio.docx"})
		if r := inspectFixture(t, "evidencias.zip", "application/zip", b, allProfiles); r.Decision == Allow {
			t.Fatal("Office document with a macro part admitted inside a ZIP")
		}
	})
	t.Run("macro extension", func(t *testing.T) {
		b := zipBytesOf(t, map[string][]byte{"relatorio.docm": mustReadCorpus(t, "document.docx")}, []string{"relatorio.docm"})
		if r := inspectFixture(t, "evidencias.zip", "application/zip", b, allProfiles); r.Decision == Allow {
			t.Fatal(".docm admitted inside a ZIP")
		}
	})
	t.Run("office profile disabled", func(t *testing.T) {
		doc := mustReadCorpus(t, "document.docx")
		b := zipBytesOf(t, map[string][]byte{"relatorio.docx": doc}, []string{"relatorio.docx"})
		if r := inspectFixture(t, "evidencias.zip", "application/zip", b, Profiles{Archives: true}); r.Decision == Allow {
			t.Fatal("Office member admitted with the Office profile disabled")
		}
	})
}

func addZIPPart(t testing.TB, original []byte, name string, body []byte) []byte {
	t.Helper()
	r, err := zip.NewReader(bytes.NewReader(original), int64(len(original)))
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	w := zip.NewWriter(&out)
	for _, f := range r.File {
		rd, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		e, err := w.CreateHeader(&zip.FileHeader{Name: f.Name, Method: zip.Deflate})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.Copy(e, io.LimitReader(rd, 64<<20)); err != nil {
			t.Fatal(err)
		}
		_ = rd.Close()
	}
	e, err := w.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.Write(body); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func unicodePathExtra(version byte, crcOf, name string) []byte {
	body := append([]byte{version}, binary.LittleEndian.AppendUint32(nil, crc32.ChecksumIEEE([]byte(crcOf)))...)
	body = append(body, name...)
	if len(body) > 0xffff {
		panic("extra field too long")
	}
	return append(binary.LittleEndian.AppendUint16(binary.LittleEndian.AppendUint16(nil, 0x7075), uint16(len(body))), body...) //nolint:gosec // Bounded by the check above; test fixture.
}

func TestZIPRound2UnicodePathExtraField(t *testing.T) {
	// zipWithExtra writes a single "notes.txt" member.
	cases := []struct {
		name  string
		extra []byte
		allow bool
	}{
		{"accented alternate", unicodePathExtra(1, "notes.txt", "anotações.txt"), true},
		{"wrong crc", unicodePathExtra(1, "other.txt", "anotações.txt"), false},
		{"wrong version", unicodePathExtra(2, "notes.txt", "anotações.txt"), false},
		{"traversal", unicodePathExtra(1, "notes.txt", "../anotações.txt"), false},
		{"absolute", unicodePathExtra(1, "notes.txt", "/etc/anotações.txt"), false},
		{"other extension", unicodePathExtra(1, "notes.txt", "anotações.exe"), false},
		{"to directory", unicodePathExtra(1, "notes.txt", "anotações/"), false},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			r := inspectFixture(t, "bundle.zip", "application/zip", zipWithExtra(t, tt.extra), allProfiles)
			if (r.Decision == Allow) != tt.allow {
				t.Fatalf("allow=%v, got %s/%s %q", tt.allow, r.Decision, r.Code, r.Detail)
			}
		})
	}
}

func TestZIPRound2DeadlineGrowsWithMembers(t *testing.T) {
	if got := zipInspectionTimeout(0, 0); got != BaseInspectionTimeout {
		t.Fatalf("empty archive deadline %s", got)
	}
	if got := zipInspectionTimeout(25<<20, 300); got != BaseInspectionTimeout+time.Second+300*ZIPEntryTimeoutStep {
		t.Fatalf("300 members deadline %s", got)
	}
	if got := zipInspectionTimeout(MaxExpandedBytes, MaxEntries); got != MaxInspectionTimeout {
		t.Fatalf("deadline not capped: %s", got)
	}
}

func TestZIPRound2UnicodePathOnlyForPlainArchives(t *testing.T) {
	field := unicodePathExtra(1, "notes.txt", "anotações.txt")
	twice := append(append([]byte{}, field...), field...)
	if r := inspectFixture(t, "bundle.zip", "application/zip", zipWithExtra(t, twice), allProfiles); r.Decision == Allow {
		t.Fatal("two Unicode Path fields admitted")
	}

	// An alternate name may not collide with another member.
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, m := range []struct {
		name  string
		extra []byte
	}{{"notes.txt", unicodePathExtra(1, "notes.txt", "other.txt")}, {"other.txt", nil}} {
		e, err := w.CreateHeader(&zip.FileHeader{Name: m.name, Method: zip.Store, Extra: m.extra})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = e.Write([]byte("plain words")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if r := inspectFixture(t, "bundle.zip", "application/zip", b.Bytes(), allProfiles); r.Decision == Allow {
		t.Fatal("alternate name colliding with another member admitted")
	}

	// Office packages keep refusing it.
	doc := rewriteFixtureExtra(t, mustReadCorpus(t, "document.docx"), "word/document.xml")
	if r := inspectFixture(t, "report.docx", "", doc, allProfiles); r.Decision == Allow {
		t.Fatal("Unicode Path admitted inside an Office package")
	}
}

// rewriteFixtureExtra copies an Office package, giving one part a Unicode Path
// extra field naming itself.
func rewriteFixtureExtra(t testing.TB, original []byte, part string) []byte {
	t.Helper()
	r, err := zip.NewReader(bytes.NewReader(original), int64(len(original)))
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	w := zip.NewWriter(&out)
	for _, f := range r.File {
		rd, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		h := &zip.FileHeader{Name: f.Name, Method: zip.Deflate}
		if f.Name == part {
			h.Extra = unicodePathExtra(1, f.Name, f.Name)
		}
		e, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.Copy(e, io.LimitReader(rd, 64<<20)); err != nil {
			t.Fatal(err)
		}
		_ = rd.Close()
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
