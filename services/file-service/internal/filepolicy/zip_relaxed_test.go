package filepolicy

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"context"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func buildCustomZIP(t testing.TB, count int, entryFn func(i int) (string, uint16, []byte)) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	w.RegisterCompressor(zip.Deflate, func(out io.Writer) (io.WriteCloser, error) {
		return flate.NewWriter(out, flate.BestSpeed)
	})
	for i := range count {
		name, method, body := entryFn(i)
		h := &zip.FileHeader{Name: name, Method: method}
		fw, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// pseudoRandomText builds deterministic valid ASCII text whose deflate ratio
// resembles real ABAP/SAP source exports (~2.5-3:1 rather than a 1000:1 bomb).
func pseudoRandomText(size int) []byte {
	out := make([]byte, size)
	var x uint32 = 0x12345678
	for i := 0; i < size; i++ {
		if i%80 == 79 {
			out[i] = '\n'
			continue
		}
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		out[i] = 'a' + byte(x%26)
	}
	return out
}

func TestZIPRealWorkTextArchiveAround3MBCompressedAccepted(t *testing.T) {
	// Simulate docs.zip: 300 SAP-style .txt exports totaling ~25 MiB expanded
	// and shrinking cleanly into a few MiB compressed.
	const entries = 300
	const eachSize = 86 * 1024 // ~25.2 MiB total uncompressed
	line := "REPORT z_sap_enhancement_"
	suffix := " DATA lv_ok TYPE abap_bool VALUE abap_true.\n"
	zipBytes := buildCustomZIP(t, entries, func(i int) (string, uint16, []byte) {
		var sb strings.Builder
		sb.Grow(eachSize)
		row := fmt.Sprintf("%s%04d.%s", line, i, suffix)
		for sb.Len()+len(row) <= eachSize {
			sb.WriteString(row)
		}
		return fmt.Sprintf("src/enh/class_%04d.txt", i), zip.Deflate, []byte(sb.String())
	})
	if len(zipBytes) > 4<<20 {
		t.Fatalf("expected realistic compressed size <= 4 MiB, got %d bytes", len(zipBytes))
	}
	r := inspectFixture(t, "docs.zip", "application/zip", zipBytes, allProfiles)
	if r.Decision != Allow || r.Code != Recognized || r.Version != Version {
		t.Fatalf("expected Allow for work text archive, got %+v", r)
	}
}

func TestZIPEntryCountAndSpecificReason(t *testing.T) {
	entries := make([]zipEntry, MaxEntries+1)
	for i := range entries {
		entries[i] = zipEntry{fmt.Sprintf("txt/file_%04d.txt", i), "sap export line\n", 0}
	}
	atLimit := inspectFixture(t, "work.zip", "", archiveFixture(t, entries[:MaxEntries]), allProfiles)
	if atLimit.Decision != Allow {
		t.Fatalf("5000 entries must be accepted: %+v", atLimit)
	}
	overLimit := inspectFixture(t, "work.zip", "", archiveFixture(t, entries), allProfiles)
	if overLimit.Decision != Indeterminate || overLimit.Code != BudgetExceeded || overLimit.LimitReason != LimitZIPTooManyEntries {
		t.Fatalf("5001 entries must return LimitZIPTooManyEntries: %+v", overLimit)
	}
}

func TestZIPStreaming50MiBTextEntryAcceptedWithoutFullBuffering(t *testing.T) {
	const textSize = 50 << 20
	payload := bytes.Repeat([]byte("SAP ABAP trace line 0001234567890abcdef\n"), textSize/40)
	zipBytes := buildCustomZIP(t, 1, func(int) (string, uint16, []byte) {
		return "large-trace.txt", zip.Store, payload
	})
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	r := inspectFixture(t, "trace.zip", "application/zip", zipBytes, allProfiles)
	runtime.ReadMemStats(&after)
	if r.Decision != Allow || r.Code != Recognized {
		t.Fatalf("50 MiB txt inside ZIP must stream cleanly: %+v", r)
	}
	if after.TotalAlloc-before.TotalAlloc > 16<<20 {
		t.Fatalf("streaming allocated %d bytes for 50 MiB text entry", after.TotalAlloc-before.TotalAlloc)
	}
}

func TestZIPStreamingLargeDelimitedAndFormulaGuards(t *testing.T) {
	const row = "1001,SAP_ACC_DOC,ok\n"
	validCSV := "id,object,status\n" + strings.Repeat(row, (3<<20)/len(row))
	validZip := buildCustomZIP(t, 1, func(int) (string, uint16, []byte) {
		return "export.csv", zip.Store, []byte(validCSV)
	})
	if r := inspectFixture(t, "export.zip", "", validZip, allProfiles); r.Decision != Allow {
		t.Fatalf("large passive CSV inside ZIP must stream: %+v", r)
	}

	formulaCSV := validCSV + "1002,=cmd|calc,bad\n"
	formulaZip := buildCustomZIP(t, 1, func(int) (string, uint16, []byte) {
		return "export.csv", zip.Store, []byte(formulaCSV)
	})
	if r := inspectFixture(t, "export.zip", "", formulaZip, allProfiles); r.Decision != Reject || r.Code != Active {
		t.Fatalf("CSV formula near EOF must still be rejected as active: %+v", r)
	}

	longLine := "a,b\n" + strings.Repeat("x", int(MaxTextBytes)+10) + ",y\n"
	longLineZip := buildCustomZIP(t, 1, func(int) (string, uint16, []byte) {
		return "huge-line.csv", zip.Store, []byte(longLine)
	})
	r := inspectFixture(t, "long.zip", "", longLineZip, allProfiles)
	if r.Code != BudgetExceeded || r.LimitReason != LimitZIPEntryTooLarge {
		t.Fatalf("single giant CSV line must hit LimitZIPEntryTooLarge: %+v", r)
	}
}

func TestZIPBombExpandedAndRetainedEntryReasons(t *testing.T) {
	bomb := deflatedFixture(t, strings.Repeat("z", 2<<20))
	rBomb := inspectFixture(t, "bomb.zip", "", bomb, allProfiles)
	if rBomb.Code != BudgetExceeded || rBomb.LimitReason != LimitZIPCompressionRatio {
		t.Fatalf("expected LimitZIPCompressionRatio, got %+v", rBomb)
	}

	// 26 entries of 10 MiB stored = 260 MiB > 256 MiB MaxExpandedBytes.
	chunk := pseudoRandomText(10 << 20)
	overExpanded := buildCustomZIP(t, 26, func(i int) (string, uint16, []byte) {
		return fmt.Sprintf("part-%02d.txt", i), zip.Store, chunk
	})
	rExp := inspectFixture(t, "huge.zip", "", overExpanded, allProfiles)
	if rExp.Code != BudgetExceeded || rExp.LimitReason != LimitZIPExpandedTooLarge {
		t.Fatalf("expected LimitZIPExpandedTooLarge, got %+v", rExp)
	}

	bigJSON := `{"v":"` + strings.Repeat("a", int(MaxTextBytes)) + `"}`
	rJSON := inspectFixture(t, "data.zip", "", archiveFixture(t, []zipEntry{{"big.json", bigJSON, 0}}), allProfiles)
	if rJSON.Code != BudgetExceeded || rJSON.LimitReason != LimitZIPEntryTooLarge {
		t.Fatalf("retained JSON > 2 MiB inside ZIP must hit LimitZIPEntryTooLarge: %+v", rJSON)
	}
}

func TestZIPOfficeContainersRetainConservativeLimits(t *testing.T) {
	entries := make([]zipEntry, MaxOfficeEntries+1)
	for i := range entries {
		entries[i] = zipEntry{fmt.Sprintf("customXml/item%d.xml", i), "<x/>", 0}
	}
	r := inspectFixture(t, "report.docx", "", archiveFixture(t, entries), allProfiles)
	if r.Code != BudgetExceeded || r.LimitReason != LimitZIPTooManyEntries {
		t.Fatalf("DOCX above MaxOfficeEntries must still fail with LimitZIPTooManyEntries: %+v", r)
	}
}

func TestZIPHiddenExecutableHTMLAndNestedArchiveAmongThousandsOfTextFiles(t *testing.T) {
	baseCount := 2000
	cases := []struct {
		name     string
		evil     zipEntry
		wantCode Code
	}{
		{"exe extension", zipEntry{"z/hidden.exe", "MZpayload", 0}, Active},
		{"disguised MZ header", zipEntry{"z/fake.txt", "MZ\x90\x00\x03\x00\x00\x00", 0}, Active},
		{"html extension", zipEntry{"z/page.html", "<html><body>hi</body></html>", 0}, Active},
		{"disguised script tag", zipEntry{"z/fake.txt", "notes\n<script>alert(1)</script>\n", 0}, Active},
		{"nested zip extension", zipEntry{"z/inner.zip", "PK\x03\x04inner", 0}, Opaque},
		{"disguised PK header", zipEntry{"z/fake.txt", "PK\x03\x04inner", 0}, Active},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entries := make([]zipEntry, baseCount+1)
			for i := range baseCount {
				entries[i] = zipEntry{fmt.Sprintf("docs/note-%04d.txt", i), "valid sap line\n", 0}
			}
			entries[baseCount] = tc.evil
			r := inspectFixture(t, "mix.zip", "application/zip", archiveFixture(t, entries), allProfiles)
			if r.Decision == Allow || r.Code != tc.wantCode {
				t.Fatalf("hidden %s got %+v, want code %s", tc.name, r, tc.wantCode)
			}
		})
	}
}

func TestProportionalInspectionTimeout(t *testing.T) {
	cases := []struct {
		name string
		size int64
		file string
		want time.Duration
	}{
		{"small text", 10 << 20, "notes.txt", 10 * time.Second},
		{"50 MiB text", 50 << 20, "notes.txt", 12 * time.Second},
		{"500 MiB text", 500 << 20, "notes.txt", 30 * time.Second},
		{"capped text", 2 << 30, "notes.txt", 60 * time.Second},
		{"zip uses expanded outer cap", 3 << 20, "docs.zip", 60 * time.Second},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := InspectionTimeout(tc.size, tc.file); got != tc.want {
				t.Fatalf("InspectionTimeout(%d, %q) = %s, want %s", tc.size, tc.file, got, tc.want)
			}
		})
	}
	if got := inspectionTimeoutForBytes(256 << 20); got != 20*time.Second {
		t.Fatalf("256 MiB expanded timeout = %s, want 20s", got)
	}
}

func TestZIPFourConcurrentStreamingInspectionsStayWellBelow512MiB(t *testing.T) {
	const entryBytes = 25 << 20
	payload := bytes.Repeat([]byte("SAP ERP inspection streaming payload line!\n"), entryBytes/42)
	zipBytes := buildCustomZIP(t, 1, func(int) (string, uint16, []byte) {
		return "concurrent.txt", zip.Store, payload
	})

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)

	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := Inspect(context.Background(), bytes.NewReader(zipBytes), int64(len(zipBytes)), "concurrent.zip", "application/zip", allProfiles)
			if err != nil {
				errs <- err
				return
			}
			if r.Decision != Allow {
				errs <- fmt.Errorf("unexpected decision: %+v", r)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if !errors.Is(err, nil) {
			t.Fatal(err)
		}
	}

	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if after.HeapAlloc > before.HeapAlloc && after.HeapAlloc-before.HeapAlloc > 64<<20 {
		t.Fatalf("concurrent ZIP inspections retained %d bytes of heap (expected << 512 MiB)", after.HeapAlloc-before.HeapAlloc)
	}
}
