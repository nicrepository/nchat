package filepolicy

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"testing/iotest"
)

func TestPDFNamePolicy(t *testing.T) {
	const header = "%PDF-1.7\n"
	pad := strings.Repeat(" ", (64<<10)-len(header)-2)
	tests := []struct {
		name string
		body string
		want Decision
	}{
		{"number sign in content", "(Plan #1244)", Allow},
		{"regular name sharing a prefix", "/AABase", Allow},
		{"passive escaped name", "/Example#20Name", Allow},
		{"long passive name before an ordinary name", "/" + strings.Repeat("a", 128) + "/Type", Allow},
		{"additional action", "/AA", Reject},
		{"escaped additional action across a read", pad + "/A#41", Reject},
		{"embedded file", "/EmbeddedFile", Reject},
		{"permissions-only encryption", "/Encrypt", Allow},
		{"open at a destination", "/OpenAction [3 0 R /Fit]", Allow},
		{"open at a destination without space", "/OpenAction[3 0 R /XYZ null null 0]", Allow},
		{"open at a destination across a read", pad + "/OpenAction [3 0 R /Fit]", Allow},
		{"open action reference", "/OpenAction 5 0 R", Reject},
		{"open action dictionary", "/OpenAction <</S /URI /URI (https://example.test)>>", Reject},
		{"escaped open action reference", "/Open#41ction 5 0 R", Reject},
		{"open action reference across a read", pad[:len(pad)-6] + "/OpenAction 5 0 R", Reject},
		{"open action followed by a name", "/OpenAction/GoTo", Reject},
		{"javascript", "/JavaScript", Reject},
		{"escaped javascript", "/Java#53cript", Reject},
		{"launch action", "/Launch", Reject},
		{"malformed escape on a restricted name", "/Launch#invalid", Reject},
		{"truncated escape on a restricted name", "/Launch#0", Reject},
		{"null escape on a restricted name", "/Launch#00", Reject},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			body := []byte(header + test.body + "\n%%EOF")
			result := inspectFixture(t, "document.pdf", "application/pdf", body, Profiles{})
			if result.Decision != test.want {
				t.Fatalf("inspection returned %s/%s, want decision %s", result.Decision, result.Code, test.want)
			}
		})
	}
}

func TestPDFNameReaderErrors(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := inspectPDFNames(ctx, strings.NewReader("/Type")); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read returned %v", err)
	}
	errRead := errors.New("reading PDF")
	if err := inspectPDFNames(context.Background(), iotest.ErrReader(errRead)); !errors.Is(err, errRead) {
		t.Fatalf("failed read returned %v", err)
	}
	if err := inspectPDFNames(context.Background(), strings.NewReader("/EmbeddedFile")); !errors.Is(err, errActive) {
		t.Fatalf("restricted name at EOF returned %v", err)
	}
}

func TestPDFNameViewerDelimiters(t *testing.T) {
	for _, ch := range []byte{0x80, 0xff} {
		if !pdfNameDelimiter(ch) {
			t.Errorf("viewer separator %#x did not end the name", ch)
		}
	}
}

func TestPDFNameViewerEscapes(t *testing.T) {
	for _, test := range []struct {
		encoded string
		decoded byte
		valid   bool
	}{
		{"#4z", '@', false},
		{"#zB", '\v', false},
		{"#4a", 'J', true},
	} {
		decoded, width, valid := decodePDFNameByte([]byte(test.encoded))
		if decoded != test.decoded || width != 3 || valid != test.valid {
			t.Errorf("escape %q got byte=%#x width=%d valid=%t", test.encoded, decoded, width, valid)
		}
	}
}

func BenchmarkPDFInspection(b *testing.B) {
	data := []byte("%PDF-1.7\n" + strings.Repeat("/Type /Page\n"+strings.Repeat("ordinary PDF page content\n", 40), 8192) + "%%EOF")
	reader := bytes.NewReader(data)
	ctx := context.Background()
	b.SetBytes(int64(len(data)))
	b.ReportAllocs()
	for b.Loop() {
		result, err := Inspect(ctx, reader, int64(len(data)), "document.pdf", "application/pdf", Profiles{})
		if err != nil || result.Decision != Allow {
			b.Fatalf("inspection returned %+v, %v", result, err)
		}
	}
}
